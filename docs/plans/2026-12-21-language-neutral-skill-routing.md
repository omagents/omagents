# Language-Neutral Skill Routing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Improve capability and phase routing across the existing 31-skill catalog without language-specific skills, while proving which skill bytes actually routed the model and making Office edits preservation-safe.

**Architecture:** Keep one language-neutral skill per capability. Core will own one effective-description overlay used consistently by discovery and rendering on all five hosts; Superpowers bodies and upstream resources remain untouched. The Office fix lands first behind real before/after evidence, followed by high-conflict description cleanup, shared resident-policy guidance, Pi shadow diagnostics, effective-catalog linting, and packed-host verification.

**Tech Stack:** Plain JavaScript ESM, Node.js `node:test`, existing Core skill discovery/rendering, Pi doctor, DSH TypeScript tests, Markdown, and the installed `officecli` help/schema plus disposable local Office fixtures. No new runtime dependency.

**Spec:** This file is the single final design and implementation plan. The hyperplan artifacts under `.omagents/hyperplan/skill-routing-20261221T083404Z/` are historical review evidence only, not implementation inputs. The removed root `todo.md` draft is superseded and must not be used.

## Global Constraints

- **One capability maps to one skill.** Never create language-specific skill variants, locale-suffixed catalog entries, or language-keyword routing. The catalog remains exactly 16 OmAgents + 15 Superpowers = 31 skills.
- Skill descriptions and bodies remain English and language-neutral. A user's language never selects a different skill; conversational responses still follow the user's language.
- Multilingual prompts are evaluation data only. They never become product description requirements or runtime language branches.
- Explicit user instructions and native skill invocations retain precedence. Direct native tool use remains the default; this is guided routing, not a mandatory methodology.
- Never edit `node_modules/superpowers`. Keep the existing full `using-superpowers` override; all other Superpowers changes in this plan are description-only overlays with upstream body and resource roots preserved.
- Core remains host-neutral and supports exactly `opencode-v1`, `opencode-v2`, `codex`, `dsh`, and `pi`. OpenCode V1 receives regression compatibility only, not V1-only behavior.
- Never delete, overwrite, or synchronize a user skill automatically. Never edit Pi's versioned materialized cache directly. Diagnose the winning source and require separate explicit approval for any user-directory mutation.
- Preserve all prompt-cache markers and placements. Bump `PI_CONTRACT_VERSION` for changed resident text; keep `DSH_REQUEST_CONTRACT_VERSION` unchanged when request shape and placement do not change.
- The installed `officecli` binary and its `help ... --json` output are the command/property schema authority. Never guess aliases or claim formula calculation, TOC refresh, formatting preservation, or batch success from OpenXML `validate` alone.
- Office smoke uses only disposable fixtures. Before an external reader run `officecli save`; before an external writer run `officecli close` successfully. Set `OFFICECLI_NO_AUTO_RESIDENT=1` before the first officecli command when nonresident operation is intended.
- Doctor/health output remains read-only, offline by default, and free of physical paths and secrets. Local smoke evidence may contain absolute paths only beneath ignored `.omagents/` storage.
- Update user-facing documentation and all five README languages in the same task. Do not publish, tag, push, mutate Git history, or change package versions without separate explicit user authorization.
- Every commit step below is conditional on explicit commit authorization at execution time; otherwise leave the verified changes uncommitted.

## Review Focus

1. **Equivalent prompts in different languages:** they select the same capability without locale-specific catalog entries. Pinned by Tasks 1 and 7 corpus/live-observation checks.
2. **Shadowed or stale skill bytes:** a green catalog or doctor warning must not be mistaken for the intended content being active. Pinned by Tasks 1, 2, and 6 path/hash observations and doctor cases.
3. **Multi-run Office edits and external writers:** zero matches, inherited/theme colors, stale residents, and schema-valid formatting loss must fail closed. Pinned by Task 2 disposable-fixture checks.
4. **Discovery/rendering divergence:** advertised and loaded descriptions must agree on every host without moving upstream resource roots. Pinned by Task 3 five-host effective-document tests.
5. **Resident-text/cache drift:** new guidance must be versioned and injected exactly once without moving Board notes or compaction prefixes. Pinned by Task 5 Pi/OpenCode/DSH cache tests.
6. **Formula and field semantics:** formula authoring, calculated results, TOC field construction, and refreshed page numbers are distinct acceptance states. Pinned by Task 2 formula/TOC fixtures.

## File Structure

- `packages/core/skills/officecli/SKILL.md`: language-neutral Office routing plus concise preservation and resident-boundary recipes.
- `packages/core/src/skills/description-overrides.js`: new data-only, host-neutral Superpowers description overlay.
- `packages/core/src/skills/render.js`: effective-frontmatter transformation shared with discovery; existing host/resource rendering remains intact.
- `packages/core/src/skills/catalog.js`: apply the same effective document before metadata parsing.
- `packages/core/src/skills/routing-policy.js`: one compact capability-preference rule for hosts that actually inject this policy.
- `packages/core/skills/{tech-debt-audit,refactor,remove-deadcode,remove-ai-slops,markitdown-converter,agents-python-tools,pre-publish-review}/SKILL.md`: direct OmAgents description and nearest-boundary updates.
- `packages/pi/src/contract.js`: resident-text version only; no placement or lifecycle change.
- `packages/pi/bin/doctor.js`: extend the existing installed-skill probe with sanitized shadow evidence.
- `evals/skill-routing/{cases.json,README.md}`: versioned semantic corpus and honest live-observation procedure.
- `packages/core/test/skills.test.js`, `tests/skills.test.js`, `tests/skill-routing-corpus.test.js`, `packages/pi/test/{contract,extension,doctor}.test.js`, `tests/{plugin-v1-skills,plugin-v2,opencode-recovery}.test.js`, `packages/dsh/test/{context,superpowers}.test.ts`: behavior and parity gates.
- `docs/skill-routing.md`: compact task-to-skill decision table and active-content evidence rules.
- Project/host agent guides, five root README languages, `packages/pi/README.md`, and `CHANGELOG.md`: synchronized user and maintainer documentation.

---

### Task 1: Freeze the Baseline and Add Honest Corpus Coverage

**Files:**
- Modify: `evals/skill-routing/cases.json`
- Create: `evals/skill-routing/README.md`
- Test: `tests/skill-routing-corpus.test.js`
- Local ignored evidence: `.omagents/skill-routing/<baseline-id>/`

**Interfaces:**
- Produces one observation per replay: `{ phase, host, model, sessionId, promptId, catalogSha256, policySha256, loadedSkills: [{ id, path, sha256 }], toolCalls: [{ name, argvRedacted }], outcome }`.
- Compute `catalogSha256` over `JSON.stringify` of the live `[{ id, description }]` entries sorted by `id`, with no added whitespace; compute `policySha256` and each skill `sha256` over the exact resident-policy and `SKILL.md` raw bytes respectively.
- `phase` is `before` or `after`; `outcome` is `matched`, `wrong_skill`, `not_selected`, `body_not_loaded`, or `tool_bypassed`.
- Committed corpus tests validate declarations only. Actual observations live under ignored `.omagents/` and are the only behavioral evidence.

- [ ] **Step 1: Capture the current environment without changing it**

Run the Pi doctor skills probe and record the current cached count and `overriddenIds`. Record the active user `officecli` path and SHA-256 separately. Do not delete or synchronize that copy.

- [ ] **Step 2: Replay the two new prompts on the unchanged baseline**

Use fresh sessions with the same host/model for before/after comparability. Use an isolated Pi config/home for Core-content experiments so the user-level `officecli` copy does not silently replace the bytes under test. Preserve the observation records defined above. If the original incident cannot be reproduced, mark its root cause `unknown` and classify subsequent work as preventive hardening.

- [ ] **Step 3: Add the two semantic cases**

Add `zh-office-surgical-edit` with prompt `把这个 docx 表格里第一行的红色文字改成新的费用说明，保留蓝色段落和其余格式，不要重建文档。`, `required_now: ["officecli"]`, and `forbidden: ["markitdown-converter", "agents-python-tools"]`.

Add `zh-office-add-row` with prompt `在 xlsx 的第 3 行后插入一行，保留现有公式引用和格式，并校验工作簿结构。`, `required_now: ["officecli"]`, and `forbidden: ["markitdown-converter", "agents-python-tools"]`.

Keep the existing explicit `python-structured-spreadsheet` case unchanged: an explicit Python/openpyxl request remains valid and is not a routing contradiction.

- [ ] **Step 4: Document the evidence boundary**

In `evals/skill-routing/README.md`, state that `tests/skill-routing-corpus.test.js` checks corpus shape and valid IDs only. Document the observation record, fresh-session requirement, active path/hash requirement, and the rule that a doctor warning or available skill ID is not behavioral proof.

- [ ] **Step 5: Validate the corpus and baseline artifacts**

Run: `node --test tests/skill-routing-corpus.test.js`
Expected: PASS; report this strictly as corpus validation. Separately verify every baseline observation has all required fields and a 64-hex hash for the catalog, policy, and each loaded skill.

- [ ] **Step 6: Commit if authorized**

```bash
git add evals/skill-routing/cases.json evals/skill-routing/README.md tests/skill-routing-corpus.test.js
git commit -m "test: define honest multilingual skill-routing evidence"
```

---

### Task 2: Make Office Routing and Surgical Editing Safe

**Files:**
- Modify: `packages/core/skills/officecli/SKILL.md`
- Test: `tests/skills.test.js`

**Interfaces:**
- The exact effective officecli description is:

```text
Use when creating, inspecting, or modifying .docx/.xlsx/.pptx structure, formatting, rows, formulas, headings, TOC, highlights, or OpenXML. Prefer officecli for surgical edits. Not for Markdown extraction (markitdown-converter), explicit Python-library requests, or evaluation the installed CLI cannot perform.
```

- Formula authoring and reference preservation belong to officecli; explicit Python workflows and evaluation outside the installed CLI's capabilities belong to `agents-python-tools`.

- [ ] **Step 1: Write the failing Office contract tests**

Assert the exact description above and body rules for: resolved direct/effective/theme color; expected match cardinality; non-target run comparison; no paragraph/cell `text` rebuild for surgical edits; format-qualified DOCX `tr`/`tc` guidance; formula `cachedValue` versus `computedValue`; TOC construction versus Word refresh; default atomic batch; and save/close before external readers/writers respectively. Assert there is no bulk-only library fallback and no instruction to close only after an external writer.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test tests/skills.test.js`
Expected: FAIL on the new officecli description and safety-contract assertions.

- [ ] **Step 3: Implement the concise description and six recipes**

Replace the current broad Python/formula boundary with the interface above. Add only these decision recipes, keeping installed help as the syntax authority:

1. **Target inventory and replacement:** snapshot the narrowest cell/paragraph/run scope with `get --json`; use an explicit run for whole-run text or the narrowest help-confirmed find/replace for substrings/cross-run text; require the expected match count; re-read and compare target and non-target run fields.
2. **Color and run formatting:** select by direct color when present, otherwise resolved `effective.color`; preserve theme metadata, highlight, fill, and non-target runs. Scope font/highlight changes to intended runs and use script-specific `font.latin`/`font.ea`/`font.cs` and `size.cs` when appropriate.
3. **Tables and structure:** distinguish DOCX `tr`/`tc` from XLSX `row`/A1 paths; re-read positional addresses after insertion/deletion; verify content, merges, widths, references, and DOCX row-scoped `cantSplit`.
4. **Formula evidence:** verify rewritten references and unaffected cells; independently compute the expected result. Treat `computedValue` as officecli evaluator agreement only when present, `cachedValue` as potentially stale, and OpenXML `validate` as an additional structural check rather than calculation proof.
5. **Headings and TOC:** use help-confirmed style IDs such as `Heading1`; distinguish complex-field construction, `updateFields` deferred update, Windows+Word `refresh`, and manual Word update. Never claim refreshed page numbers without refresh/readback evidence.
6. **Batch and resident boundaries:** use default atomic batch for surgical edits, reject any failed/rolled-back/unexpected-skipped result, and perform final readback. Save before an external reader and close before an external writer; never set the nonresident variable after a resident already exists.

- [ ] **Step 4: Run the Office contract tests to verify they pass**

Run: `node --test tests/skills.test.js`
Expected: PASS.

- [ ] **Step 5: Exercise disposable Office fixtures**

With the installed officecli, test a multi-run DOCX containing direct/inherited/theme colors and a workbook with formulas crossing the insertion point. Include zero/one/multiple match cases and a valid-plus-invalid atomic batch. Record match counts, before/after run inventories, formula/reference readback, batch rollback evidence, and resident flush ordering. Do not use a user document.

- [ ] **Step 6: Replay the two Office prompts and apply the P0 gate**

Repeat Task 1 observations with the changed Core bytes. Both prompts must load the intended officecli path/hash and satisfy their expectations without an agents-python-tools detour. If selection still fails, stop later phases and diagnose catalog visibility, selection, body loading, or tool choice; do not claim the incident is fixed.

- [ ] **Step 7: Commit if authorized**

```bash
git add packages/core/skills/officecli/SKILL.md tests/skills.test.js
git commit -m "fix: route surgical Office edits to officecli safely"
```

---

### Task 3: Add One Effective-Description Boundary for Every Host

**Files:**
- Create: `packages/core/src/skills/description-overrides.js`
- Modify: `packages/core/src/skills/render.js`
- Modify: `packages/core/src/skills/catalog.js`
- Test: `packages/core/test/skills.test.js`
- Test: `tests/skills.test.js`, `tests/plugin-v1-skills.test.js`, `tests/plugin-v2.test.js`, `packages/pi/test/skills.test.js`, `packages/codex/test/{installer,setup-regression}.test.js`, `packages/dsh/test/superpowers.test.ts`

**Interfaces:**
- `skillDescriptionOverride({ source, id }): string | undefined` returns a host-neutral override from `description-overrides.js`.
- `applySkillDescriptionOverride(content, { source, id }): string` replaces only the top-level frontmatter description and its continuation lines, using a JSON-quoted YAML scalar. It preserves the body, unknown frontmatter fields, line endings, and all resource paths.
- Discovery and rendering both call `applySkillDescriptionOverride` before parsing frontmatter. `definition.directory` remains the upstream resource root.
- Initial Superpowers override:

```text
brainstorming = Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan.
```

- [ ] **Step 1: Write failing effective-document fixtures**

Cover quoted, unquoted, and multiline descriptions plus unknown frontmatter and companion/script assets. For every `SKILL_HOSTS` entry, assert identical effective name/description in discovery, rendered metadata, and rendered frontmatter; unchanged body/assets; and the exact brainstorming override. Include a missing-description fixture that remains invalid rather than being silently repaired.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test packages/core/test/skills.test.js tests/skills.test.js`
Expected: FAIL because no generic description overlay exists.

- [ ] **Step 3: Implement the data-only overlay and shared transformation**

Add `skillDescriptionOverride` and `applySkillDescriptionOverride` with the interfaces above. Do not generalize full-body `skill-overrides`, add another catalog root, or change the 31 IDs. Apply the same transformation in `discoverSkills` and `renderSkillForHost` before frontmatter parsing.

- [ ] **Step 4: Verify Core parity**

Run: `node --test packages/core/test/skills.test.js tests/skills.test.js`
Expected: PASS, including upstream resource-root and body-preservation assertions.

- [ ] **Step 5: Verify host consumers**

Run:

```bash
node --test tests/plugin-v1-skills.test.js tests/plugin-v2.test.js packages/pi/test/skills.test.js packages/codex/test/installer.test.js packages/codex/test/setup-regression.test.js
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh
```

Expected: PASS. Assert V1 still collects companion resources from the upstream directory, V2 registers the effective info, Codex writes effective frontmatter, DSH `list()`/`get()` agree, and Pi rewrites same-version materialized content when the effective digest changes.

- [ ] **Step 6: Commit if authorized**

```bash
git add packages/core/src/skills/description-overrides.js packages/core/src/skills/render.js packages/core/src/skills/catalog.js packages/core/test/skills.test.js tests/skills.test.js tests/plugin-v1-skills.test.js tests/plugin-v2.test.js packages/pi/test/skills.test.js packages/codex/test/installer.test.js packages/codex/test/setup-regression.test.js packages/dsh/test/superpowers.test.ts
git commit -m "feat(core): unify effective skill descriptions across hosts"
```

---

### Task 4: Resolve the Declared High-Conflict Description Pairs

**Files:**
- Modify: `packages/core/src/skills/description-overrides.js`
- Modify: `packages/core/skills/{tech-debt-audit,refactor,remove-deadcode,remove-ai-slops,markitdown-converter,agents-python-tools,pre-publish-review}/SKILL.md`
- Test: `packages/core/test/skills.test.js`, `tests/skills.test.js`

**Interfaces:**
- Add exactly these Superpowers overrides through Task 3's map:

| ID | Effective description |
|---|---|
| `systematic-debugging` | `Use when investigating a code bug, test failure, or unexpected program behavior before proposing fixes. Not for diagnosing skill selection, session routing, or Superpowers itself (diagnosing-superpowers).` |
| `diagnosing-superpowers` | `Use when diagnosing why a Superpowers session or skill route went wrong, including missed skills, repeated work, or unexpected cost. Not for investigating code bugs or test failures (systematic-debugging).` |
| `writing-plans` | `Use when requirements or an approved design are ready to become a multi-step implementation plan. Not for open-ended requirements discovery (brainstorming), executing a plan (executing-plans), or independent subagent implementation (subagent-driven-development).` |
| `executing-plans` | `Use when implementing an existing plan yourself in the current session. Not for writing a new plan (writing-plans) or delegating independent plan tasks to subagents (subagent-driven-development).` |
| `subagent-driven-development` | `Use when executing an existing plan through independent tasks assigned to fresh subagents in the current session. Not for inline plan execution (executing-plans) or dispatching unrelated independent tasks (dispatching-parallel-agents).` |
| `dispatching-parallel-agents` | `Use when two or more independent tasks can proceed without shared state or sequential dependencies. Not for sequential phases of one plan (subagent-driven-development) or inline execution (executing-plans).` |
| `requesting-code-review` | `Use when implementation is complete and another reviewer should assess the changes before merge or PR. Not for processing feedback already received (receiving-code-review) or running release gates (pre-publish-review).` |
| `receiving-code-review` | `Use when evaluating and acting on code-review feedback already received. Not for requesting a new review (requesting-code-review).` |
| `verification-before-completion` | `Use when about to claim work is complete, fixed, or passing, before a commit or PR. Not for running declared publication and release-readiness gates (pre-publish-review).` |

- Use these exact direct OmAgents descriptions:

| ID | Effective description |
|---|---|
| `tech-debt-audit` | `Use when performing a read-only technical-debt assessment with independent collectors and versioned findings evidence. Not for modifying code (refactor, remove-deadcode, or remove-ai-slops).` |
| `refactor` | `Use for behavior-preserving structural changes with typed findings, risk-aware approval, and fail-closed verification. Not for deleting unreachable code (remove-deadcode), cleaning generated-code quality issues (remove-ai-slops), or read-only audits (tech-debt-audit).` |
| `remove-deadcode` | `Use when removing code proven unreachable through static and dynamic reachability evidence, with explicit approval for risky removals. Not for general behavior-preserving restructuring (refactor), style cleanup (remove-ai-slops), or read-only audits (tech-debt-audit).` |
| `remove-ai-slops` | `Use when cleaning evidence-backed redundancy or low-quality generated code without changing intended behavior or deleting user work on authorship alone. Not for reachability-based deletion (remove-deadcode), general restructuring (refactor), or read-only audits (tech-debt-audit).` |
| `markitdown-converter` | `Use when extracting a local PDF, DOCX, PPTX, EPUB, or Outlook MSG document into Markdown for reading. Not for plain-text reads, live web pages, Office structure or formatting edits (officecli), or typed data/formula processing (agents-python-tools).` |
| `agents-python-tools` | `Use when choosing between the persistent OmAgents base Python environment and an isolated project overlay, or when an explicit Python-library workflow needs project dependencies. Not for surgical Office structure or formatting edits that officecli supports.` |
| `pre-publish-review` | `Use when asked for a pre-publish or release-readiness check using declared project gates and a side-effect-free publication plan. Not for general completion evidence before a commit or PR (verification-before-completion); never publish without explicit authorization.` |

- Keep the existing `using-superpowers` full override and the existing `work-with-pr` description unchanged.

- [ ] **Step 1: Write failing exact-description and boundary tests**

Assert every string above against effective post-override metadata on all five hosts. Assert the fixed `Not for` relationships and that no description introduces language-specific routing or changes the catalog IDs.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test packages/core/test/skills.test.js tests/skills.test.js`
Expected: FAIL on the new exact descriptions.

- [ ] **Step 3: Apply only the declared description changes**

Populate the Superpowers map and edit the seven OmAgents files. Add at most one nearest-boundary sentence to each code-maintenance body; do not duplicate a four-row table across all bodies and do not alter upstream Superpowers bodies.

- [ ] **Step 4: Run description and corpus tests**

Run: `node --test packages/core/test/skills.test.js tests/skills.test.js tests/skill-routing-corpus.test.js`
Expected: PASS. Report the last command as corpus validation, not observed model routing.

- [ ] **Step 5: Commit if authorized**

```bash
git add packages/core/src/skills/description-overrides.js packages/core/skills packages/core/test/skills.test.js tests/skills.test.js
git commit -m "fix: disambiguate high-conflict skill descriptions"
```

---

### Task 5: Add Capability-Preference Guidance Without Cache Regression

**Files:**
- Modify: `packages/core/src/skills/routing-policy.js`
- Modify: `packages/pi/src/contract.js`
- Test: `packages/pi/test/{contract,extension}.test.js`, `tests/{plugin-v1-skills,plugin-v2,opencode-recovery}.test.js`, `packages/dsh/test/{context,superpowers}.test.ts`

**Interfaces:**
- Append exactly this rule to `SKILL_ROUTING_POLICY`:

```text
When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason.
```

- Set `PI_CONTRACT_VERSION` from 3 to 4. Keep `DSH_REQUEST_CONTRACT_VERSION` at 1 and every existing contract/bootstrap marker unchanged.

- [ ] **Step 1: Write failing resident-policy and cache tests**

Assert the new sentence exactly once in supported controller contracts, Pi version 4, unchanged DSH shape version 1, stable markers, unchanged child-bootstrap suppression, and unchanged Board/compaction placement. Add an assertion for the new sentence rather than relying only on tests that import the whole policy dynamically.

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `node --test packages/pi/test/contract.test.js packages/pi/test/extension.test.js`
Expected: FAIL on the new sentence and version 4.

- [ ] **Step 3: Implement the sentence and Pi text-version bump**

Do not add a Codex resident channel, inject controller text into OpenCode/DSH children, move Board notes, or add a new per-turn message. Capability descriptions from Tasks 2–4 remain the delivery mechanism for Codex and delegated children.

- [ ] **Step 4: Verify Pi cache and manifest behavior**

Run: `node --test packages/pi/test/contract.test.js packages/pi/test/extension.test.js`
Expected: PASS, including exact-once injection, versioned manifest evidence, replay idempotence, compaction stability, and request-tail Board placement.

- [ ] **Step 5: Verify OpenCode and DSH composition**

Run:

```bash
node --test tests/plugin-v1-skills.test.js tests/plugin-v2.test.js tests/opencode-recovery.test.js
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh
```

Expected: PASS; the new rule appears only in the intended parent/controller channels and all existing prefix/Board invariants remain green.

- [ ] **Step 6: Commit if authorized**

```bash
git add packages/core/src/skills/routing-policy.js packages/pi/src/contract.js packages/pi/test tests packages/dsh/test
git commit -m "fix: prefer declared capability tools without cache drift"
```

---

### Task 6: Extend Existing Pi Shadow Diagnostics Safely

**Files:**
- Modify: `packages/pi/bin/doctor.js`
- Test: `packages/pi/test/doctor.test.js`
- Test: `packages/pi/test/skills.test.js`

**Interfaces:**
- Preserve `evidence.overriddenIds` and the installed-ID union. Add `evidence.shadowedSkills: [{ id, source }]`, where `source` is one of `config-skills`, `user-agents`, `project-pi`, or `project-agents`; no physical path is emitted.
- A bundled skill shadowed by a valid higher-priority skill yields `skills.status = "warn"`, not missing/fail. Remediation says the Core copy is inactive and advises comparison; it never claims the user copy is stale without evidence.
- Unknown project trust remains `not_checked`; untrusted project roots and invalid skill definitions do not reserve names.

- [ ] **Step 1: Write failing shadow-evidence tests**

Cover collisions in `<config-dir>/skills`, `~/.agents/skills`, trusted `.pi/skills`, and ancestor `.agents/skills`; human/JSON warning output; installed-ID union; no physical paths; untrusted exclusion; unknown-trust `not_checked`; invalid name/description exclusion; and zero filesystem mutation.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test packages/pi/test/doctor.test.js packages/pi/test/skills.test.js`
Expected: FAIL on `shadowedSkills` and warning presentation.

- [ ] **Step 3: Extend the existing installed-skill probe only**

Reuse its current root discovery and trust behavior. Track source labels alongside names, emit the sanitized records, and preserve all existing `overriddenIds` consumers. Do not add automatic sync/deletion or another divergent project-root scan.

- [ ] **Step 4: Run the Pi tests to verify they pass**

Run: `node --test packages/pi/test/doctor.test.js packages/pi/test/skills.test.js`
Expected: PASS.

- [ ] **Step 5: Record current-machine evidence**

Run the read-only Pi doctor and confirm the current officecli override is reported as a warning with sanitized source evidence. This diagnoses the active source; it does not authorize changing it.

- [ ] **Step 6: Commit if authorized**

```bash
git add packages/pi/bin/doctor.js packages/pi/test/doctor.test.js packages/pi/test/skills.test.js
git commit -m "feat(pi): diagnose shadowed bundled skills safely"
```

---

### Task 7: Add Effective-Catalog Lint, Documentation, and Final Gates

**Files:**
- Modify: `packages/core/test/skills.test.js`, `tests/documentation.test.js` only if new documented invariants need pinning
- Create: `docs/skill-routing.md`
- Modify: `AGENTS.md`, `packages/core/AGENTS.md`, `packages/pi/AGENTS.md`, `packages/pi/README.md`
- Modify: `README.md`, `README.zh-cn.md`, `README.ja.md`, `README.ko.md`, `README.tr.md`, `CHANGELOG.md`

**Interfaces:**
- Effective descriptions on all 31 skills and all five hosts match `/^Use (?:when|for|only when)\b|\bTrigger\b/`, are at most 320 JavaScript UTF-16 code units, and satisfy the fixed `Not for` relationships declared in Task 4.
- The routing document distinguishes structural Office edits, explicit/unsupported Python evaluation, code audits/refactoring/deletion/cleanup, requirements/planning/execution, review direction, release gates, and session diagnosis.
- Lint runs on effective post-override metadata, never by editing or requiring changes under `node_modules`.

- [ ] **Step 1: Add the effective-catalog lint and documentation checks**

Assert exact 31 IDs, no locale-suffixed Core skill documents or catalog variants, trigger grammar, the 320-unit cap, fixed `Not for` pairs, and discovery/render/frontmatter agreement on every host. Include positive/negative fixtures for the exact length and grammar boundaries.

- [ ] **Step 2: Run the lint to verify the final descriptions**

Run: `node --test packages/core/test/skills.test.js tests/skills.test.js tests/documentation.test.js`
Expected: effective-description lint PASS; any newly added documentation-invariant test FAILS until Step 3 adds the required documentation.

- [ ] **Step 3: Write the routing and override documentation**

Document the language-neutrality rule, effective-description boundary, upstream resource ownership, observation-versus-corpus distinction, Pi shadow semantics, and the compact decision table. Synchronize all five README languages and Pi/agent guides in the same change; add one CHANGELOG entry without claiming measured model improvement unless Task 2/final observations prove it.

- [ ] **Step 4: Run formatting and the complete unit/type gates**

Run: `npm run format:check && npm test`
Expected: PASS on the current supported Node/platform environment. Build DSH before its tests wherever the repository test command does not do so itself.

- [ ] **Step 5: Run deterministic lifecycle and packed delivery gates**

Run, in order:

```bash
npm run test:eval -- --suite all
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

Expected: PASS. Packed probes must prove the effective descriptions and override assets reach OpenCode V1/V2, Codex, DSH, and Pi with exactly 31 skills. No network seeding or dependency installation is part of these commands.

- [ ] **Step 6: Complete final live observations**

Repeat the Office prompts and a small set of phase/conflict prompts using the Task 1 record format. Confirm expected skill-load sequences and intended path/hash values. If live observations were not run, report only deterministic delivery and corpus validation; never convert missing evidence into a routing-success claim.

- [ ] **Step 7: Commit if authorized**

```bash
git add packages/core/test/skills.test.js tests/documentation.test.js docs/skill-routing.md AGENTS.md packages/core/AGENTS.md packages/pi/AGENTS.md packages/pi/README.md README.md README.zh-cn.md README.ja.md README.ko.md README.tr.md CHANGELOG.md
git commit -m "docs: define language-neutral skill routing and verification"
```

## Completion Criteria

- Exactly 31 language-neutral skills remain; no language-specific variant or language-keyword routing exists.
- The two Office corpus cases are structurally valid and separately backed by actual before/after observations before any causal fix is claimed.
- Office surgical-edit guidance fails closed on wrong match counts, non-target formatting changes, stale resident state, batch rollback, unverified formula results, and unrefreshed TOC claims.
- Discovery, rendered metadata, and rendered frontmatter agree on every host; upstream Superpowers bodies and resources remain intact.
- The shared policy reaches only its real controller channels, Pi's resident-text version is updated, and every cache/placement invariant remains green.
- Pi doctor emits sanitized shadow warnings without mutating user skills or treating intentional overrides as missing/stale by default.
- Effective-catalog lint, full tests, lifecycle evals, offline pack/isolated-install checks, and browser composition pass. Any unexecuted live-model evidence is reported explicitly rather than inferred from unit tests.
