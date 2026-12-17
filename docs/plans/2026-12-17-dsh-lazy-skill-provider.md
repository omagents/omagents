# DSH Lazy Skill Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Register OmAgents and Superpowers skills with DSH as lazy skill providers so catalog discovery returns metadata and only `get()` renders the selected body.

**Architecture:** Core's catalog keeps discovery but adds optional per-entry error isolation. The DSH adapter registers two native `SkillProvider` instances (`omagents`, `superpowers`) that map Core definitions to candidates and render a single selected body with `renderSkillForHost(definition, "dsh")`. Existing activation, health, and disposal guards are retained.

**Tech Stack:** Node.js ESM, TypeScript (DSH adapter), `@deepseek-ai/dsh-skill` 0.3.0-rc.3, `@omagents/core` ESM, Node test runner.

**Spec:** `docs/specs/2026-12-17-dsh-lazy-skill-provider-design.md`

## Global Constraints

- DSH support remains `>=0.3.0-rc.3 <0.3.1-0`; do not add 0.2.x compatibility.
- Do not change Board path, persistence fields, notification semantics, Remote authorization, cancellation behavior, compaction-safe context, or Client UI structure.
- Do not change the Superpowers bootstrap prompt, MCP registration behavior, or Codex/OpenCode code.
- Keep all skill paths and resource bases absolute and independent of cwd.
- Run tests before implementation for each new behavior and verify them failing for the intended reason.

## Review Focus

- A skill file becomes unreadable during discovery: the other 33 skills remain listed and skills health is degraded rather than the whole catalog disappearing.
- A selected skill fails to render after listing: only that lookup returns `undefined`, other skills still load, and the error is not misreported as a Host failure.
- A lookup is aborted: cancellation propagates instead of being recorded as a skill failure.
- A provider registration is disposed or reactivated: stale providers cannot serve skills and catalog changes are invalidated.
- A duplicate skill name from a lower-precedence DSH provider: the OmAgents/Superpowers candidate keeps its previous runtime priority.

---

### Task 1: Core catalog per-entry error isolation

**Files:**
- Modify: `packages/core/src/skills/catalog.js`
- Test: `packages/core/test/skills.test.js`

**Interfaces:**
- Consumes: existing `listSkillDefinitions({ host })` behavior.
- Produces: `listSkillDefinitions({ host, onError })`; `onError(error, entryName)` is invoked once for each skill directory whose discovery fails, and that entry is skipped. Root `readdirSync` failures still throw.

- [ ] **Step 1: Write the failing test**

In `packages/core/test/skills.test.js`, add:

```js
test("listSkillDefinitions isolates one unreadable skill when onError is supplied", (t) => {
  const doctor = listSkillDefinitions({ host: "dsh" }).find((skill) => skill.name === "doctor")
  assert.ok(doctor)
  const original = fs.readFileSync
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (file === doctor.path) throw new Error("unreadable doctor skill")
    return original.call(this, file, ...args)
  })
  const failures = []
  const definitions = listSkillDefinitions({
    host: "dsh",
    onError(error, name) {
      failures.push({ error, name })
    },
  })
  assert.equal(definitions.length, 33)
  assert.equal(definitions.some((skill) => skill.name === "doctor"), false)
  assert.equal(failures.length, 1)
  assert.equal(failures[0].name, "doctor")
  assert.match(failures[0].error.message, /unreadable doctor skill/)
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test --workspace @omagents/core -- --test-name-pattern "listSkillDefinitions isolates"`
Expected: FAIL because `onError` is ignored and `listSkillDefinitions` throws.

- [ ] **Step 3: Implement optional per-entry error handling in `catalog.js`**

Pass `onError` through `discoverSkills`; wrap each directory's path selection/frontmatter read in `try/catch`. On failure with a function `onError`, call `onError(error, entry.name)` and return `[]`; without a callback, rethrow. Keep root directory read failures throwing.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test --workspace @omagents/core -- --test-name-pattern "listSkillDefinitions isolates"`
Expected: PASS.

- [ ] **Step 5: Run the Core skill suite**

Run: `npm test --workspace @omagents/core`
Expected: all Core tests pass.

---

### Task 2: Lazy DSH skill providers

**Files:**
- Modify: `packages/dsh/src/host/register-skills.ts`
- Test: `packages/dsh/test/skills.test.ts`

**Interfaces:**
- Consumes: `listSkillDefinitions({ host: "dsh", onError })`, `renderSkillForHost(definition, "dsh")`, `@deepseek-ai/dsh-skill` `SkillProvider`, `SkillCandidate`, `SkillDefinition`, `SkillProviderControl`, `SkillProviderObservation`.
- Produces: `registerDshSkills(ctx, health)` registers providers named `omagents` and `superpowers`; candidates expose metadata and an opaque locator, while `get()` returns the rendered definition.

- [ ] **Step 1: Replace the eager-registration test expectations with failing provider tests**

In `packages/dsh/test/skills.test.ts`, update the first real-registry test and add:

1. List through a real `SkillRegistry`, assert 34 summaries, 19 `omagents` + 15 `superpowers`, absolute `path` and `resourceBase.path`, and metadata matching Core discovery. For each skill call `get()` and assert the body equals `renderSkillForHost(definition, "dsh").body` and key DSH semantics still hold.
2. Capture providers from a fake registry implementing `registerProvider(create)`; call `list()` and assert candidates have no `content` property and are split across `omagents` and `superpowers`; call `get(candidate)` and assert the body is rendered.
3. Add a discovery-failure test: mock `fs.readFileSync` to throw for the selected `doctor` skill path before `root.skills.list()`, assert 33 skills are listed, `health.skills.status === "degraded"`, and the diagnostic names `doctor` while other capabilities remain ready.
4. Add a render-failure test: list first, then mock `fs.readFileSync` to throw for the selected `deep-research` skill path; assert `root.skills.get("deep-research")` returns `undefined`, `root.skills.get("doctor")` still loads, and only skills health is degraded with a render diagnostic.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd packages/dsh && node test/run.js skills`
Expected: FAIL because the fake registry has no `registerProvider` and the current adapter calls `register()` for all 34 bodies.

- [ ] **Step 3: Implement providers in `register-skills.ts`**

- Keep health reset, inject/delayed activation, cleanup, and disposal structure.
- Inside `activate`, replace the `for ... register()` loop with two `registry.registerProvider((control) => provider)` calls, one per source.
- `list(options)` calls `listSkillDefinitions({ host: "dsh", onError })`, checks control/lookup signals, filters by provider source, converts definitions to candidates with `rank: 250`, absolute `resourceBase`, invocation policy, and `locator: definition`. Return an incomplete observation when discovery was incomplete.
- `get(candidate, options)` validates the locator's source, calls `renderSkillForHost(locator, "dsh")`, checks signals after rendering, and returns the full `SkillDefinition` with `content: rendered.body`.
- Record deduplicated diagnostics: `ERR_DSH_SKILL_DISCOVERY`, `ERR_DSH_SKILLS_UNAVAILABLE`, `ERR_DSH_SKILL_REGISTRATION`, and `ERR_DSH_SKILL_RENDER`.
- Keep disposal diagnostics `ERR_DSH_SKILL_DISPOSAL` and prevent late activation after Host disposal.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd packages/dsh && node test/run.js skills`
Expected: PASS.

- [ ] **Step 5: Typecheck and build the DSH package**

Run: `npm run typecheck --workspace @omagents/omagents-dsh && npm run build --workspace @omagents/omagents-dsh`
Expected: exit 0.

---

### Task 3: Update Loader fakes and lifecycle coverage

**Files:**
- Modify: `packages/dsh/test/loader.test.ts`

**Interfaces:**
- Consumes: `registerDshSkills()` using `skills.registerProvider()`.
- Produces: delayed activation, reactivation, and teardown fakes that model provider registration and disposal.

- [ ] **Step 1: Update the fake skill registries to capture `registerProvider` calls**

Replace `register(skill)` fakes with `registerProvider(create)` fakes that capture each provider, expose a single `activated.resolve()` after both providers are registered, and mark each provider disposed when its returned disposer runs. Update assertions from 34 registrations to 2 providers (`omagents`, `superpowers`) and verify both are disposed on service removal/reactivation and Host teardown.

- [ ] **Step 2: Run Loader tests to verify the new expectations**

Run: `cd packages/dsh && node test/run.js loader`
Expected: PASS after the fake update; fail before if the fakes do not support `registerProvider`.

---

### Task 4: Documentation and change record

**Files:**
- Modify: `CHANGELOG.md`
- Modify: `AGENTS.md`
- Modify: `packages/dsh/AGENTS.md`

**Interfaces:**
- Consumes: completed lazy provider behavior.
- Produces: accurate repository guidance and release note.

- [ ] **Step 1: Update `CHANGELOG.md`, `AGENTS.md`, and `packages/dsh/AGENTS.md`**

Document that `registerDshSkills()` exposes the 34 skills through native lazy providers (metadata in `list()`, body rendering in `get()`), preserving precedence, absolute resources, diagnostics, and disposal.

- [ ] **Step 2: Run documentation tests**

Run: `node --test tests/documentation.test.js`
Expected: PASS.

---

### Task 5: Full verification and cleanup

**Files:**
- Verify repository gate.

- [ ] **Step 1: Run the complete unit and workspace tests**

Run: `npm test`
Expected: zero failures across root, Core, OpenCode, Codex, and DSH suites.

- [ ] **Step 2: Run the release gate**

Run: `npm run release:check -- --allow-dirty`
Expected: formatting, build, tests, pack, packed-install, and browser gates pass (`Release gate passed for 0.19.0`).

- [ ] **Step 3: Clean temporary artifacts**

Remove temporary logs and generated clean-room directories when possible without touching unrelated user work.

- [ ] **Step 4: Report results and leave the worktree ready for integration**

Summarize changed files, red/green evidence, gate results, and any cleanup that was blocked by permissions.
