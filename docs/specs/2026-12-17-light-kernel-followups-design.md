# Light-Kernel Follow-Ups Design

Date: 2026-12-17

Status: Approved for implementation in the existing session. This document covers three
independently reversible follow-ups to the progressive-disclosure work. It does not authorize a
release; versioning, tagging, publishing, and Git mutation remain separate actions.

## Context

The prior slices made skill bodies lazy and moved large MCP catalogs to native on-demand tool
schemas. The remaining audit findings are smaller and independent:

1. Every top-level DSH prompt still embeds the complete rendered `using-superpowers` body.
2. DSH still starts Python base provisioning during Host startup even though most sessions never
   use Python.
3. The Search Proxy validates tool-result envelopes and text blocks but not the required fields
   of non-text content blocks, so a malformed provider result can be reported as success instead
   of triggering fallback.

The MCP capability broker and deferred MCP connection work are explicitly out of scope. The user
decided that the added protocol and lifecycle complexity is not justified by the measured savings.

## Goals

- Keep the always-on DSH prompt small while preserving the skill-first routing behavior.
- Move Python base provisioning to first actual use without weakening health, disposal, or project
  overlay behavior.
- Treat malformed non-text MCP content as a fallback-eligible protocol failure.
- Keep every change covered by failure-first tests and the full release gate.

## Non-Goals

- No change to OpenCode or Codex bootstrap rendering. Their `using-superpowers` text comes from the
  pinned Superpowers dependency, not from this adapter.
- No MCP connection broker, task-scoped capability activation, or per-server ownership model.
- No change to the Job Board, notification semantics, Remote authorization, cancellation, or the
  Client UI.
- No change to Python project overlays or on-demand package installation.

## 1. Resident DSH Routing Contract

### Decision

Replace the rendered `using-superpowers` body in the resident top-level prompt with a short,
static routing contract. The full skill body stays in the native catalog and remains loadable
through the `skill` tool; the resident contract tells the model not to reload it because the
behavioral rules are already present.

The contract keeps only the behavior that must survive without a skill lookup:

- Invoke a relevant skill before any response or action, including exploration and questions.
- Route creative work and plans to `brainstorming`; route bugs and unexpected behavior to
  `systematic-debugging`.
- Process skills choose the approach; implementation skills execute it.
- Announce `Using [skill] to [purpose]` and follow the selected skill.
- Never rely on remembered skill text; invoke the current version.
- User instructions take precedence over skills.

### Why not keep the full body

The full body is roughly 3.3 KB per top-level request plus the tool mapping. Most of it is
elaboration (red-flag table, platform notes) that only matters after a skill is invoked, and the
full text is already available lazily. The short contract preserves the routing decision while
removing the repeated cost.

### Acceptance

- Top-level prompts contain `You have superpowers`, the routing examples, and the DSH tool
  mapping.
- Top-level prompts no longer contain the full body's `## Red Flags` or `## Platform Adaptation`
  sections.
- Subagent prompts still omit the controller bootstrap.
- `skill("using-superpowers")` still returns the full upstream body.
- Existing deterministic acceptance routing (creative request to `brainstorming`, bug to
  `systematic-debugging`) still passes.

## 2. First-Use Python Base Provisioning

### Decision

`provisionDshPython()` becomes a controller that does no work at Host startup. It exposes an
idempotent `ensure()` operation:

- The first `ensure()` starts Core base provisioning with the same isolated options as before.
- Concurrent calls share one in-flight promise.
- A success is memoized for the rest of the runtime; the Python health record clears any previous
  diagnostic.
- A failure records the existing `ERR_DSH_PYTHON_PROVISIONING` diagnostic without rejecting the
  skill lookup, and allows a later `ensure()` to retry.
- Disposal prevents late completion from mutating health.

`registerDshSkills()` accepts an optional `ensurePython` callback. When `get()` renders a skill
whose body references the base environment path, it awaits that callback before returning the
body. Skills that do not reference the base environment, including `brainstorming`, remain
immediate.

### Why trigger on skill load

DSH has no Python-execution hook, and scripts run from skill instructions. A skill that references
`~/.venvs/omagents` is the earliest reliable signal that Python may be needed. Awaiting readiness
before returning that body removes the race where a fast model runs a rendered Python command
before the interpreter or `jinja2` exists.

Measured cost on this machine with an existing base is about 77 ms of asynchronous subprocess work.
On a fresh machine the same work creates the venv and installs `jinja2`; deferring it keeps that
cost out of every session that never uses Python.

### Acceptance

- Host startup does not call `ensureBaseEnvironment`.
- Fetching a non-Python skill does not provision; fetching `deep-research` or another rendered
  skill that references the base path triggers exactly one provisioning operation.
- Concurrent requests share one operation; a successful operation is not repeated.
- Failure degrades only Python health, keeps the body available, and a later request may retry and
  clear the diagnostic.
- Disposal and late completion cannot mutate health.
- Project overlays and non-core packages remain untouched.

## 3. Search Proxy Content Block Validation

### Decision

Add one shared validator for MCP tool-result content blocks to the existing
`search-proxy/remote-client.mjs` module and use it from both `RemoteMcpClient.callTool()` and the
router's backend-result validation. The known MCP content block types are:

| Type | Required fields |
|---|---|
| `text` | `text` string |
| `image` | `data` string, `mimeType` string |
| `audio` | `data` string, `mimeType` string |
| `resource_link` | `name` string, `uri` string |
| `resource` | `resource.uri` string and exactly one of `resource.text` or `resource.blob` |

Unknown block types and malformed known blocks are protocol failures. A protocol failure is
fallback-eligible, so the router can move to the next provider instead of returning malformed
content as success.

### Why validate in both places

`RemoteMcpClient` is the production transport boundary; the router also accepts injected clients
in tests and custom factories, and its success path is where fallback is decided. Sharing one
validator keeps both boundaries identical without adding a seventh Search Proxy module.

### Acceptance

- Every known valid block shape passes through unchanged; existing embedded-resource tests keep
  their exact output.
- Malformed image/audio/resource/resource-link blocks and unknown types fail as protocol errors.
- A malformed non-text result from the first provider triggers the next provider attempt.
- Existing text, envelope, auth, HTTP-status, cancellation, and redaction behavior is unchanged.

## Verification

Each slice lands with failure-first focused tests, then the DSH build and suite. The combined
release candidate runs `npm run release:check` from a clean tree before version alignment and
tagging.