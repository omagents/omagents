# Codex and DSH host evidence channels

**Status:** evidence tracking only. This document and its probe do not enable LSP mutation, trusted research dispatch, project trust, or any other previously unsupported capability.

Run the bounded host-surface probe from the repository root:

```sh
node packages/core/scripts/host-evidence-probe.js
```

The probe uses bounded, shell-free CLI commands, follows an installed Codex shim to its declared package entry, inspects the local DSH package and declarations, and checks the exported DSH profile-boot entry without booting a profile. A DSH schema dump runs only with an isolated temporary `DSH_HOME`, which is removed afterward. Output contains host versions, interface classifications, and E1 evaluations; it omits command output, environment values, paths, schemas, and error details.

Every channel and composite requirement is evaluated by `evaluateEvidence` from `packages/core/src/evidence.js`:

- **Available** means the inspected host surface has a concrete channel contract and the channel's E1 status is `supported`.
- **Unproven** means the channel is missing, unavailable, malformed, version-mismatched, or not verifiable. Its E1 status remains `unknown`; an explicit refutation remains `unsupported`.
- An available channel contract is not a live session invocation, a language-server activation, or permission to enable a capability. Server resolution, secure I/O, OS mutation primitives, and existing static host restrictions remain independent gates.
- CLI help, config schemas, and `OMAGENTS_*` environment-shaped values are interface evidence only. They never become connection, session, root, role, trust, grant, or research proof by themselves.

## Required channels

| Channel                    | E1 requirement                    | Evidence required before relying on it                                                                                                                                                                                        |
| -------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection isolation       | `lsp:connection-attestation`      | A host-proven `one-connection-one-session/v1` binding for a Codex stdio connection. DSH's native per-call tool path does not use this stdio requirement, but no such independent attestation is claimed.                      |
| Session binding            | `lsp:session-binding`             | A bounded identity derived from the real host session or Agent, never a request argument or self-declared environment value.                                                                                                  |
| Workspace root             | `lsp:workspace-root`              | The host session's canonical, absolute, existing workspace, revalidated by the adapter.                                                                                                                                       |
| Session role               | `lsp:session-role`                | Host-derived primary/subagent classification; absence is not treated as a proven role.                                                                                                                                        |
| Project trust              | `trust:trusted`                   | A real host trust decision. Project config, compatibility grants, approval prompts, and package manifests are not substitutes.                                                                                                |
| Mutation grant             | `lsp:mutation-grant`              | A trusted host grant bound to the exact preview and secure mutation operation.                                                                                                                                                |
| Recovery grant             | `lsp:recovery-grant`              | A trusted host grant bound to the exact recovery decision and transaction.                                                                                                                                                    |
| Research pre-start barrier | `hook:research.pre-start-barrier` | Durable native admission before dispatch, bound to the exact run, action, attempt generation, and host identity, with crash-unknown reconciliation. A native subagent call, job id, or eventual result alone is insufficient. |

The composite `lspBinding` evaluation requires connection isolation plus session/root/role for Codex stdio, and session/root/role for DSH's native per-call path. `secureMutation` additionally requires trust, a mutation grant, and `os:secure-mutation`. `researchDispatch` requires session/root/role plus the durable pre-start barrier. These evaluations describe evidence readiness only; they do not override the host manifests or adapter policy.

## Current inspected snapshot

The snapshot below comes from a live `node packages/core/scripts/host-evidence-probe.js` run in this worktree (exit 0). It is a point-in-time host audit, not a claim about other installations or later versions.

### Codex `0.144.6`

Interface findings:

- The global shim resolves to an `@openai/codex` `0.144.6` package, so package metadata is **available**.
- The CLI is **unavailable** (`cli-version-failed`): its launcher reports that the optional platform package `@openai/codex-linux-x64` is missing. Consequently the config schema is **unproven** (`cli-unavailable`). This installed version also predates the repository's currently audited Codex `0.172` baseline.
- No usable host entry point was found that proves the required runtime channels. The existing OmAgents stdio transport accepts only an explicit host attestation, and the default installer supplies none.

| Channel / evaluation         | Finding                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Connection isolation         | **Unproven**                                                                                                                    |
| Session binding              | **Unproven**                                                                                                                    |
| Workspace root               | **Unproven**                                                                                                                    |
| Session role                 | **Unproven**                                                                                                                    |
| Project trust                | **Unproven**                                                                                                                    |
| Mutation and recovery grants | **Unproven**                                                                                                                    |
| Research pre-start barrier   | **Unproven**                                                                                                                    |
| `lspBinding`                 | `unknown`, first missing descriptor `lsp:connection-attestation`                                                                |
| `secureMutation`             | `unknown`, first missing descriptor `lsp:connection-attestation`; Codex also remains statically unsupported for secure mutation |
| `researchDispatch`           | `unknown`, first missing descriptor `lsp:session-binding`                                                                       |

Before any future enablement, Codex must provide a working, version-audited host interface that proves one stdio connection per session and supplies bounded host-derived session, role, and canonical root values. Static MCP `env` configuration is not that proof. Mutation would separately require a real trust decision, an exact host grant, and a verified secure mutation primitive; trusted research would separately require the durable pre-start barrier. None is enabled by this probe.

### DSH `0.3.0-rc.4`

Interface findings:

- No global `dsh` command is on `PATH`, but the local package's `lib/bin.js` entry successfully reports `0.3.0-rc.4`; CLI/package, API declarations, and the `@deepseek-ai/dsh/profile-boot` exports are **available**.
- `@deepseek-ai/dsh-agent` exposes `Agent.id: SessionId`, the live `Agent.session`, and tool execution's `exec.agent`. `@deepseek-ai/dsh-session` exposes the durable `Session.header`, its documented canonical absolute `cwd`, and `origin?: SessionOrigin` with the explicit `subagent` classification. These are **available** session, root, and role channel contracts.
- The config schema is **unproven** (`config-schema-failed`): the isolated schema command exits unsuccessfully in this environment. No schema field is promoted to evidence.
- Re-running the probe against `0.3.0-rc.4` reproduces every finding above unchanged: the version, entry point, and
  `profile-boot` exports stay **available**, session/root/role stay **supported**, and the config schema stays
  **unproven** (`config-schema-failed`). The inspected native tool path derives identity per call; it does not establish a Codex-style stdio connection attestation. No host-proven project trust, LSP mutation/recovery grant, or durable research pre-start barrier was verified.

| Channel / evaluation         | Finding                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| Connection isolation         | **Unproven**; not required by the native per-call binding evaluation                                 |
| Session binding              | **Available** from the real Agent/session contract                                                   |
| Workspace root               | **Available** from the canonical session-header contract; runtime canonicalization is still required |
| Session role                 | **Available** from session-header `origin`                                                           |
| Project trust                | **Unproven**                                                                                         |
| Mutation and recovery grants | **Unproven**                                                                                         |
| Research pre-start barrier   | **Unproven**                                                                                         |
| `lspBinding`                 | `supported` for the native per-call evidence set only                                                |
| `secureMutation`             | `unknown`, first missing descriptor `trust:trusted`                                                  |
| `researchDispatch`           | `unknown`, first missing descriptor `hook:research.pre-start-barrier`                                |

The available DSH binding channels do not activate an engine or prove secure I/O. Project-level server configuration stays disabled without explicit host-proven trust and an approved command. Apply, rollback, and recovery stay closed without a host-issued grant and secure mutation evidence. Trusted research stays unsupported until DSH supplies a durable native pre-start admission contract; native job/subagent lifecycle observations and eventual outcomes do not prove that barrier.

## Upgrade tracking procedure

1. Run the probe on the actual upgraded host and preserve its JSON output with the upgrade evidence.
2. Confirm that CLI and inspected package versions agree. A mismatch leaves API-derived channels unproven instead of combining surfaces from different hosts.
3. Review newly discovered upstream APIs against the exact evidence semantics above. An unrecognized or merely similar field stays unproven until a collector and fail-closed tests establish its meaning.
4. Add runtime evidence only through the host adapter. Never add an environment shortcut, a schema-field promotion, a pathname fallback, or a static capability override.
5. Recheck the independent secure I/O, server-resolution, OS primitive, grant, and durable-admission gates, then run the complete verification suite. Update this document from the new live result without changing existing capability support by documentation alone.
