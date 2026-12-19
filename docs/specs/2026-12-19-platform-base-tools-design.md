# Per-host base-tool policy (design)

**Status:** implemented for steps 1-4 (steps 5-6 follow the platform-profile work)
**Date:** 2026-12-19
**Scope:** OpenCode (V1/V2), Codex, DSH, Pi — how OmAgents surfaces and routes its base tools on each host
**Trigger:** Pi ran noticeably fewer parallel lanes than OpenCode on the same work, and an audit showed why: the same capability is described by three different mechanisms across four hosts.

## 1. Observed divergence

| Host | OmAgents-registered tools | Resident parallel guidance | Where it lives |
|---|---|---|---|
| OpenCode V1/V2 | `parallel_status`, `cancel_task`, `read_artifact`, `research_dispatch` (explicit `unsupported`), `lsp` | ✅ full `<Parallel_Execution>` | **system prompt** |
| DSH | `parallel_status`, `cancel_task`, `read_artifact`, `research_dispatch` (explicit `unsupported`), `lsp`, `/ps` | ✅ `<Parallel_Execution>` + DSH tool mapping | **`systemPrompt.section`** |
| Pi | `subagent`, `parallel_status`, `cancel_task`, `read_artifact`, `wait_for_jobs`, `research_create_run`/`seal`/`dispatch`/`status`, `lsp`, `/ps` | ❌ none until 852cd1e, now in the routing contract | **user message** (`context`) |
| Codex | none — native multi-agent only, `lsp` as `mcp__lsp__lsp` | ❌ none | **skill text rewrites** (`CODEX_TOOL_MAPPING`) |

So the same product capability was expressed three ways: a hand-written system block (OpenCode, DSH), a hand-written user-message contract (Pi), and a table of literal sentence substitutions inside skill rendering (Codex). Nothing compares them, so a host can silently fall behind — which is exactly what happened: Pi had the *richest* tool surface and the *weakest* guidance, and Codex has no resident guidance at all.

## 2. Root causes

1. **Guidance is hand-written per adapter.** `packages/opencode/src/parallel.js` (`PARALLEL_SYSTEM_PROMPT`, `PARALLEL_SYSTEM_PROMPT_V2`), `packages/dsh/src/host/prompt.ts` (`DSH_PARALLEL_INSTRUCTIONS`), and `packages/pi/src/contract.js` each re-author the same policy. Adding a tool to one host does not touch the others.
2. **Tool inventory and guidance are unlinked.** Pi registers ten tools; before 852cd1e its resident text named four. There is no test that says "every registered tool must be reachable from resident text".
3. **Placement strength silently varies.** OpenCode and DSH put the policy in a system section; Pi can only put it in a user message; Codex has no channel at all and relies on skill text. Placement is a first-class capability difference, but it was never written down.
4. **Naming diverges with no completeness check.** The same tool is `subagent` (Pi), native `subagent` (OpenCode V2), `task(background: true)` (OpenCode V1), native `subagent(description, prompt)` (DSH), `spawn_agent` (Codex V1) / `fork_turns: "none"` (Codex V2), and `lsp` vs `mcp__lsp__lsp`. Mappings live in three places (`render.js` `TOOL_MAPPINGS`, adapter prompts, Codex literal rewrites) and a stale mapping key fails *silently*.
5. **`HOST_METADATA` already knows the truth.** `packages/core/src/capabilities.js` declares per host whether cancel, continuation, input, lsp, process-tree, secure-mutation, keyed-dispatch, and artifact-write are supported and what evidence each needs. The prompts never read it, so the documented capability and the model-facing text drift apart.
6. **Codex rewrites prose by literal substitution** (`"Multiple `task` calls in one response execute simultaneously."` → `"Independent `spawn_agent` calls execute asynchronously…"`). Any change to the source sentence silently disables the rewrite; only the `lsp` entry carries a comment that it differs per host.

## 3. Design: one policy object, rendered per host

### 3.1 `resolveHostToolPolicy(host, …)`

New Core module `packages/core/src/hosts/tool-policy.js`:

```js
resolveHostToolPolicy({
  host,                 // "opencode-v1" | "opencode-v2" | "codex" | "dsh" | "pi"
  hostVersion,
  capabilities,         // resolveHostCapabilities() output
  profile,              // OS profile (separate axis, see §7)
  liveTools,            // what the adapter actually registered
})
```

Returns one frozen, host-neutral policy object:

| Field | Meaning |
|---|---|
| `placement` | `"system" \| "context" \| "skill-only"` — the strongest channel this host actually offers. Pi moved from `context` to `system` once `before_agent_start` was found to chain a `systemPrompt` return; the earlier "no system-prompt surface" claim was wrong. |
| `tools[]` | per base tool: `{ id, hostName, availability, semantics, guidanceLine }` |
| `parallel` | `{ concurrencyStatement, join: "wait_for_jobs" \| "push" \| "native", delivery, scale, childLimits[] }` |
| `unsupported[]` | `{ id, reason }` for capabilities the host cannot prove — always stated, never omitted |
| `naming[]` | every host spelling the skills may emit, with the canonical base tool it maps to |
| `render()` | the exact resident text for this host and placement |

Invariants: the object is derived only from `capabilities` + `profile` + `liveTools`; no hand-written host branch inside; a host that proves nothing gets an explicit `unsupported` list rather than an empty section.

### 3.2 Per-host base-tool matrix

`—` = absent on that host. Native = the host's own tool, which OmAgents must not re-register.

| Base tool | OpenCode V1/V2 | Codex | DSH | Pi |
|---|---|---|---|---|
| shell/file natives | host native: `read`, `write`, `edit`, `bash`, `grep`, `glob` | host native: `shell`, `apply_patch`, `read_file` equivalents | host native: `read`, `write`, `edit`, `apply_patch`, `bash`, `grep`, `glob` | host native: `read`, `write`, `edit`, `bash`, optional `grep`/`find`/`ls` |
| delegate a lane | native `task(background: true)` (V1) / native `subagent` (V2) — always background | native `spawn_agent` (V1) / `fork_turns: "none"` (V2) | native `subagent(description, prompt)` — async, no `cwd` | **OmAgents `subagent`** → one-shot `pi -p --no-session` child |
| delivery of outcomes | pushed notices → Board note; `experimental.idle` acknowledges (heuristic) | native mailbox delivery | native lifecycle events (`subagent/start`, `subagent/end`) + settlement | Board note at request tail + wake-on-idle when idle TUI |
| join | `—` (push) | `—` (native) | `—` (native lifecycle) | **`wait_for_jobs`** (default 120 s, live partial status) |
| authoritative read | `parallel_status` | `—` (no Board) | `parallel_status` | `parallel_status` |
| human view | `/ps` | `—` | `/ps` | `/ps` |
| cancel | `cancel_task` → `session.interrupt` | native `close_agent` | `cancel_task` → `subagents.interrupt` | `cancel_task` → supervisor group signal (POSIX) |
| continuation / steer | native session follow-up rounds only | native `send_input`/`resume_agent` (V1), `followup_task` (V2) | `—` one-shot | `—` one-shot |
| `read_artifact` | ✅ | `—` (no Board/artifact scope) | ✅ | ✅ |
| trusted research | `research_dispatch` = explicit `unsupported` | `—` | `research_dispatch` = explicit `unsupported` | `research_create_run`, `research_seal_run`, `research_dispatch`, `research_status` |
| `lsp` | native `lsp` | `mcp__lsp__lsp` (fail-closed without attestation) | native `lsp` | native `lsp` |
| MCP naming | V1 flat (`github_list_issues`), V2 `tools.<server>.<tool>` | `mcp__<server>__<tool>` | `mcp__<server>__<tool>` | `mcp__<server>__<tool>` + `exposure` |
| resident guidance channel | system prompt | skill text only | system section + context | user-message contract |

The matrix is the deliverable: each row states **what the model is told** as well as what exists, so a host can never be silently weaker.

### 3.3 Rules the policy enforces

1. **Placement rule.** If the host exposes a system-prompt surface, the policy must render there. A weaker channel (context message, skill text) is allowed only as a **declared exemption** with a reason, pinned by a test. Pi's user-message contract is currently such an exemption; it must stay declared, not accidental.
2. **Surface rule.** Every tool the host can register appears in the policy; every tool the policy names exists in `liveTools` or in `unsupported[]`. A mismatch is a test failure at registration time, not a discovery on the OS matrix.
3. **Concurrency rule.** Any host whose delegation surface runs lanes concurrently must say so in one sentence. Pi and Codex run long enough to matter and both were missing it.
4. **Join rule.** The policy states the host's real join model: `push` (OpenCode, Codex), `native lifecycle` (DSH), or explicit `wait_for_jobs` (Pi). Never invent a join tool for a push host, never omit it for Pi.
5. **Honesty rule.** Child limits are stated where they exist (Pi: one-shot, fresh context, no steer/resume; OpenCode: no verified input; DSH: one-shot; Codex: native fork semantics). No host is described with another host's semantics.
6. **Naming rule.** Skills render through `naming[]`; a skill that names a tool with no mapping fails rendering instead of silently emitting an OpenCode name on Pi or Codex.

## 4. Anti-recurrence: parity tests, not prose discipline

| Test | Fails when |
|---|---|
| placement parity | a host with a system surface renders its policy elsewhere without a declared exemption |
| surface parity | a registered tool is missing from the policy, or the policy names an unregistered tool |
| guidance parity | a registered capability is absent from that host's rendered text (generalises the Pi 10-tool test to all four hosts) |
| naming parity | a skill-visible tool name has no mapping for the current host, or a mapping key no longer matches any source text |
| honesty parity | a host's rendered text claims concurrency/join/cancel semantics its `HOST_METADATA` operations do not support |
| snapshot parity | a host's rendered block changes without a reviewable snapshot diff |

All six run on one OS: they compare Core-derived structures, not live host behaviour. The OS matrix in CI stays as real-host smoke.

## 5. Migration plan

| Step | Change | Pinned by |
|---|---|---|
| 1 | Land `resolveHostToolPolicy` + `render()` in Core; move the three existing hand-written texts in **verbatim** so behaviour is unchanged | snapshot tests per host, zero text diffs |
| 2 | Add the six parity tests; expect them to fail for Codex (skill-only, no block) and confirm Pi/OpenCode/DSH | failing-then-passing parity suite |
| 3 | Replace Codex literal substitutions for sentences Core owns with policy-driven rendering; keep literal rewrites only for third-party (superpowers) prose, and make a stale key fail | naming-parity test |
| 4 | Adapters read the policy instead of their own constants (`PARALLEL_SYSTEM_PROMPT*`, `DSH_PARALLEL_INSTRUCTIONS`, Pi `CONTRACT`) | no duplicated policy text remains (grep guard) |
| 5 | Add the OS qualifier per tool entry (from the separate platform profile) so a host block can state "on darwin, `lsp` navigation is unsupported" without a second policy | profile-matrix tests |
| 6 | Document the matrix in AGENTS.md and each host README; drop per-host prose that paraphrases it | doc tests |

## 6. Non-goals

- Not unifying host semantics: a one-shot child stays one-shot, a push host stays push. The policy makes differences explicit, not invisible.
- Not re-registering native host tools (Codex multi-agent, OpenCode `subagent`, DSH `subagent`).
- Not adding a join tool to push hosts, or an acknowledgement claim where the host has no acknowledgement boundary.
- Not moving Pi's contract into a system prompt unless Pi exposes such a surface; the exemption is declared and tested instead.

## 7. Separate axis: OS differences

Operating-system behaviour (descriptor-pinned reads on Linux only, Windows filename rules, directory fsync, POSIX process groups) is orthogonal to this host policy and stays in the platform-profile work. Its current regressions — macOS `/var` ancestor pinning, a `:` in a completion filename, the Windows tenure fsync — are being fixed separately; this design only requires that the host matrix carry the OS qualifier so the model is told the effective availability on the machine it is running on.

## 8. Ownership

Step 1–2 are pure Core and can land now. Step 3 touches Codex skill rendering, step 4 touches the three adapter prompt modules (Pi's was just rewritten in 852cd1e), step 5 depends on the platform profile, step 6 touches docs. None of them overlap the in-flight OS fixes.

## 9. Delivered in this pass

- `packages/core/src/hosts/tool-policy.js`: the policy module, exported from Core (`resolveHostToolPolicy`, `renderHostToolPolicy`, `auditHostToolPolicy`, `hostToolName`, `HOST_TOOL_HOSTS`, `BASE_TOOL_IDS`, `HOST_TOOL_POLICY_CODES`, `HostToolPolicyError`).
- OpenCode V1/V2 (`parallel.js`), DSH (`prompt.ts`), and Pi (`contract.js`) now render the policy instead of hand-writing it; the OpenCode generation difference survives as policy data, not duplicated prose.
- Codex keeps its skill-text channel, but its one live delegation rewrite is derived from `policy.delegation.call`, and its `lsp` spelling comes from the policy naming table (`hostToolMapping()` in `render.js`).
- `packages/core/test/tool-policy.test.js`: eight parity tests covering placement, surface, guidance, concurrency/join honesty, registration agreement, naming completeness, snapshot bounds, and unknown-host refusal.
- Evidence: `npm test` on Linux — 694 root, 54 Codex, 984 Core (+8), 189 DSH, 21 OpenCode, 236 Pi, all passing.

Follow-up delivered after this pass, because prompt-only guidance was shown to fail in practice:

- **Pi moved to the `system` channel.** `before_agent_start` chains a returned `systemPrompt`, so the policy now rides there instead of a user message. The contract keeps only routing, tool mapping, and outcome semantics.
- **Enforcement at the tool boundary.** `packages/core/src/hosts/wait-guard.js` classifies a shell command (`detectPollingSleep`, `assessToolCallWait`) and Pi wires it to `tool_call`, so a polling sleep is blocked with the sanctioned replacements instead of merely discouraged. Retry pacing, scripts, quoted text, and `OMAGENTS_ALLOW_SLEEP=1` pass through.

Steps 5 (OS qualifier per tool) and 6 (matrix in per-host READMEs) remain, and step 5 waits on the platform-profile work.