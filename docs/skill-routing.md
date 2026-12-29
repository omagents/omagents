# Language-Neutral Skill Routing

OmAgents keeps one capability-oriented catalog: **16 OmAgents + 15 Superpowers = 31** skills on `opencode-v1`, `opencode-v2`, `codex`, `dsh`, and `pi`. Skill descriptions and bodies are English and language-neutral. The user's language changes the conversational response language, never the skill ID or catalog variant. Multilingual prompts are evaluation fixtures, not runtime routing branches.

Explicit user instructions and explicit native skill invocations take precedence. Coherent delegable work defaults to subagents, while trivial bounded actions use native tools directly; the routing contract is guidance, not a mandatory methodology.

## Effective descriptions and upstream ownership

OmAgents skills declare their descriptions in their Core `SKILL.md` files. Host-neutral Superpowers description replacements live only in the `description-overrides.js` module at `packages/core/src/skills/description-overrides.js`. Both discovery and rendering call `applySkillDescriptionOverride` before parsing frontmatter, so the advertised description, rendered metadata, and rendered frontmatter are the same effective document on every host.

This boundary changes metadata only. Superpowers bodies, companion documents, scripts, and resource roots remain at their upstream locations, and the existing Core-owned full `using-superpowers` override remains intact. Contributors must **never edit `node_modules/superpowers`** and must not add locale-suffixed skill documents or catalog entries.

The effective-catalog lint checks all 31 IDs on every host, the fixed `Not for` relationships, and these boundaries:

```js
;/^Use (?:when|for|only when)\b|\bTrigger\b/
```

- A description must match that exact trigger grammar.
- Its JavaScript `.length` must be at most **320 JavaScript UTF-16 code units**; astral characters count as two units.
- Discovery, rendered metadata, and rendered frontmatter must agree.
- No lint step edits or requires changes beneath `node_modules`.

Run the focused checks with:

```bash
node --test packages/core/test/skills.test.js tests/skills.test.js tests/documentation.test.js
```

## Decision table

Choose the smallest skill that matches the requested operation and phase. The exclusions below are routing boundaries, not bans on an explicit user-selected tool or a documented project pipeline.

| Request or phase                                                                                                                                    | Select                           | Boundary                                                                                                                                                         |
| :-------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structural Office creation, inspection, or editing in `.docx`, `.xlsx`, or `.pptx`, including rows, formulas, headings, TOC, highlights, or OpenXML | `officecli`                      | Prefer surgical capability-tool edits over an ad-hoc library script; preserve non-target content and formatting.                                                 |
| Extract a local PDF, DOCX, PPTX, EPUB, or Outlook MSG into Markdown for reading                                                                     | `markitdown-converter`           | Not structural Office editing or live web fetching.                                                                                                              |
| Explicit Python-library workflows, or evaluation the installed CLI cannot perform                                                                   | `agents-python-tools`            | Formula authoring/reference preservation supported by officecli stays with `officecli`; verify and state the concrete unsupported operation before falling back. |
| Read-only technical-debt assessment with independent collectors and versioned findings                                                              | `tech-debt-audit`                | Does not modify code.                                                                                                                                            |
| Behavior-preserving restructuring with typed findings and verification                                                                              | `refactor`                       | Not reachability-based deletion, generated-code cleanup, or a read-only audit.                                                                                   |
| Reachability-proven deletion with approval for risky removals                                                                                       | `remove-deadcode`                | Not general restructuring or style cleanup.                                                                                                                      |
| Evidence-backed generated-code cleanup without deleting user work on authorship alone                                                               | `remove-ai-slops`                | Not reachability-based deletion or general restructuring.                                                                                                        |
| Ambiguous requirements or design exploration                                                                                                        | `brainstorming`                  | Not a clear bounded edit or an already approved design.                                                                                                          |
| Approved requirements/design to implementation plan                                                                                                 | `writing-plans`                  | Not open-ended discovery or plan execution.                                                                                                                      |
| Execute a small, cohesive plan inline that fits one context                                                                                                                     | `executing-plans`                | Not writing a new plan or delegating independent tasks.                                                                                                          |
| Execute delegable plan tasks through fresh subagents, including sequential phases                                                                                              | `subagent-driven-development`    | Not inline execution or unrelated parallel work.                                                                                                                 |
| Independent tasks without shared state or sequential dependencies                                                                                   | `dispatching-parallel-agents`    | Not sequential phases of one plan.                                                                                                                               |
| Request a new review before merge or PR                                                                                                             | `requesting-code-review`         | Not feedback already received or release gates.                                                                                                                  |
| Evaluate review feedback already received                                                                                                           | `receiving-code-review`          | Not requesting a new review.                                                                                                                                     |
| Declared release-readiness gates and a side-effect-free publication plan                                                                            | `pre-publish-review`             | Not general completion evidence; never publish without explicit authorization.                                                                                   |
| Completion evidence before commit or PR                                                                                                             | `verification-before-completion` | Not the declared publication/release gate set.                                                                                                                   |
| Code bug or test failure, or unexpected program behavior                                                                                            | `systematic-debugging`           | Not diagnosis of skill selection or a Superpowers session.                                                                                                       |
| Superpowers session or skill-route diagnosis, including missed skills, repeated work, or unexpected cost                                            | `diagnosing-superpowers`         | Not investigation of a code bug or test failure.                                                                                                                 |

When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid. Otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason.

Approved plans and multi-step tasks execute continuously: load the matching plan-execution skill before task 1, preferring subagent-driven-development for multi-phase, multi-repository, long-running, or fresh-context work and reserving executing-plans for small cohesive plans. Sequential dependencies are delegated serially with predecessor evidence, not used as a reason to stay inline. After finishing a task, commit, or phase continue in the same run rather than ending with a progress summary or asking whether to continue. Context pressure is not completion: compact and resume, or hand off to a fresh subagent. Stop only when the work is complete, the user must decide, or an irreversible, destructive, security-sensitive, or externally visible action needs approval.

## Evidence boundaries

**Corpus validation is not behavioral evidence.** `tests/skill-routing-corpus.test.js` validates declaration shape, exact prompts, and valid skill IDs. A green corpus, catalog lint, doctor result, cached count, or available skill ID does not prove that a model selected or loaded the intended skill.

A live observation uses the record format in `evals/skill-routing/README.md`: one fresh session per prompt, comparable host/model/settings, actual tool events, expected skill-load sequence, and the active skill path and raw-byte SHA-256. It also records `catalogSha256` over compact sorted `[{ id, description }]` JSON and `policySha256` over the exact resident-policy bytes. Raw transcripts and redacted tool calls support the outcome; assistant prose alone does not.

Every new attempt labels `probeType` as `natural` (the exact prompt without routing-only instructions) or `explicit` (an explicitly selected skill or routing-only probe), and labels `completion` as `completed` or `incomplete`. A completed attempt has `incompleteReason` set to `null` and one classified outcome; an incomplete attempt has an explicit reason and `outcome: null`. Preserve its raw events, partial observation, and reason after timeouts, aborts, or missing required evidence rather than silently dropping the attempt.

Accordingly, incomplete attempts are excluded from matched counts, and natural and explicit results are reported separately with attempted, completed, incomplete, and matched totals plus rate denominators. Historical observations without these fields retain their original limitations and require an inseparable per-attempt sidecar carrying the same semantics before entering a new assessment; without one, they are historical context and cannot enter new matched aggregates.

The original Office incident was not reproduced in the baseline observations: both baseline prompts selected and loaded `officecli`. The root cause remains `unknown`, and the description/policy work is preventive hardening. Before/after observations establish selection and body loading for the sampled Pi/model/settings only; therefore no causal improvement claim is allowed. Separate disposable Office fixtures prove only the recorded CLI operations on the tested platform/version, not model-executed editing, other platforms, unverified formula results, or refreshed Word TOC page numbers.

## Pi shadow semantics

Pi gives valid higher-priority skills precedence from `<config-dir>/skills`, `~/.agents/skills`, and, only in a trusted project, `.pi/skills` and ancestor `.agents/skills` directories. OmAgents omits its same-named materialized copy so Pi keeps the winning skill without a catalog collision. Invalid definitions do not reserve names, untrusted project roots are excluded, and unknown project trust remains `not_checked`.

The read-only doctor reports each bundled skill shadow in `shadowedSkills` records shaped as `[{ id, source }]`, where `source` is one of `config-skills`, `user-agents`, `project-pi`, or `project-agents`. A shadow is a **warning** because the Core copy is inactive; it is **not missing or stale** by default. Output contains no physical paths or secrets and does not infer which copy is newer.

The doctor never mutates user skills, never synchronizes or deletes a winning copy, and never treats an intentional override as permission to change it. Compare the active path and hash before drawing a routing conclusion. Any user-directory mutation requires separate explicit approval; the versioned materialized cache is derived state and is never edited in place as a routing fix.
