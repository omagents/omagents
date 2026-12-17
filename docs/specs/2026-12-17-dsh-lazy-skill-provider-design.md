# DSH Lazy Skill Provider Design

**Date:** 2026-12-17

## Context

The DSH host exposes skill summaries through `ctx.skills.list()` and rendered bodies through `ctx.skills.get()`. OmAgents already benefits from summary-first model disclosure, but `registerDshSkills()` eagerly renders and registers all 34 skill bodies when the skill registry becomes available. That keeps full instruction bodies in process memory and repeats all host-specific rendering work at activation even when a session never invokes those skills.

DSH 0.3 provides the exact lifecycle seam for deferred bodies: `ctx.skills.registerProvider()`. A provider returns lightweight candidates from `list()` and loads one complete definition from `get()` only when the registry selects that candidate. The registry owns catalog caching, invalidation, invocation policy checks, and scoped lookup.

## Goals

1. Register the 19 OmAgents and 15 Superpowers skills as native DSH skill providers instead of runtime registrations.
2. Return only catalog metadata from `list()`: name, description, selected absolute path, source, provider, absolute directory resource base, invocation policy, and an opaque locator. Do not render bodies or attach `content`.
3. Render exactly the selected skill body in `get()` through `renderSkillForHost(definition, "dsh")`.
4. Preserve the existing observable contract: 34 skills, 19 `omagents` + 15 `superpowers`, absolute paths and resource bases independent of cwd, `SKILL.dsh.md` overrides, DSH tool/script/path rendering, provider labels, and prior runtime precedence.
5. Preserve per-skill failure isolation and independent health reporting.
6. Preserve delayed skill-service activation, reactivation, and repeat-safe disposal with catalog invalidation.

## Non-Goals

- Do not change the always-on Superpowers bootstrap prompt or parallel-execution prompt.
- Do not add an MCP capability broker, per-task leases, or forward DSH `toolLoading`.
- Do not change Board persistence, recovery, notifications, Remote authorization, cancellation, compaction-safe context, or the Web Client.
- Do not change OpenCode or Codex rendering or Codex installation.
- Do not add new host versions or broaden the DSH compatibility range.

## Design

### Provider split

`registerDshSkills()` registers two providers named `omagents` and `superpowers`. Each provider filters Core's DSH definitions by `source` and reports the matching `source` and `provider` fields. This preserves the provider label that the previous runtime registrations carried while satisfying DSH's rule that a candidate's `provider` equal the registering provider's `name`.

### Catalog metadata

Each candidate carries:

- `name`, `description`, and `path` from the Core discovery result;
- `source` and `provider` equal to the provider name;
- `rank: 250`, preserving the rank of the previous DSH runtime registrations (`RUNTIME_RANK`) so existing duplicate-name precedence remains unchanged;
- `resourceBase: { kind: "directory", path: definition.directory }`;
- `invocation: { modelInvocable: true, userInvocable: true }`;
- `locator`: the Core discovery definition, used by `get()`.

A definition with a missing name or description fails only that candidate and records a skill diagnostic. It does not abort the provider catalog.

### Lazy body loading

`get(candidate)` validates that the opaque locator belongs to this provider, calls `renderSkillForHost(locator, "dsh")`, and returns the DSH `SkillDefinition` with:

- `content: rendered.body`;
- `name`, `description`, `path` from the rendered result;
- the same absolute `resourceBase`, `source`, `provider`, and invocation policy as the candidate.

No other body is read or rendered. Aborted lookups propagate cancellation rather than becoming skill-load diagnostics.

### Failure isolation and health

Core's `listSkillDefinitions()` gains an optional `onError(error, entryName)` callback. Without it, behavior is unchanged. With it, a failure while discovering one skill records the error and skips only that entry; a failure reading the skills root still throws.

The DSH provider reports:

- per-skill discovery failure as `ERR_DSH_SKILL_DISCOVERY`; the catalog is returned as an incomplete observation so DSH does not cache the partial result;
- root discovery failure as `ERR_DSH_SKILLS_UNAVAILABLE`, returning an empty incomplete observation;
- invalid candidate metadata as `ERR_DSH_SKILL_REGISTRATION`;
- a per-skill render/load failure as `ERR_DSH_SKILL_RENDER`, with `get()` returning `undefined`.

Diagnostics are deduplicated within one provider activation. Provider/root failures do not block other skills or capabilities, and host health remains independent. Existing disposal diagnostics and delayed-activation behavior remain unchanged.

### Lifecycle

Provider registration happens inside the existing `activate(inner)` boundary and uses the DSH registry's synchronous `registerProvider()` effect. Provider `list()` and `get()` check the registration control signal and lookup signal. Cleanup disposes both provider registrations, which invalidates catalog caches; the existing `disposed` guard prevents late activation after Host teardown.

## Acceptance Criteria

1. A real `SkillRegistry` lists 34 skills from two providers with absolute paths/resource bases, 19 `omagents` and 15 `superpowers`, without bodies in candidates.
2. Invoking one skill renders only that body and returns the expected DSH-rendered content; provider disposal removes all skills and invalidates discovery.
3. A discovery failure for one skill lists the other 33 and degrades only skills health with a diagnostic naming the failed skill.
4. A render failure for one skill returns `undefined` for that skill, leaves other skills loadable, and degrades only skills health.
5. Delayed skill-service activation/reactivation and Host teardown dispose providers without late registration.
6. Existing DSH tests, root tests, packed-install tests, and browser verification pass.
