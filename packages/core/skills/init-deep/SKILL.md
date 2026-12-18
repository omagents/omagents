---
name: init-deep
description: "Use when the user asks for init-deep, AGENTS.md generation, or hierarchical agent context; generate sparse validated local deltas, preserve existing files, and support deterministic init-deep --check staleness checks."
---

# Init-Deep: Sparse, Validated AGENTS.md Context

Create an `AGENTS.md` only where a directory has a **real local delta** worth adding to inherited context. A directory tree full of repeated summaries wastes context and becomes stale quickly.

Use no loop or delegation queue. Inventory, generation, diff review, and checking are separate explicit steps.

## 1. Inventory With Host-Available Tools

Use only directory/search/read tools exposed by the current host; never assume a particular optional tool exists. On Pi, `read` and `bash` are the baseline. Use `ls`, `find`, and `grep` only when actually exposed in the current tool list; otherwise use `bash` for directory/search discovery or another actually exposed native discovery tool, then read files with `read`. Other hosts use their available equivalents. Respect ignore rules and do not scan `.git`, dependency directories, or generated build output as source evidence.

Read the actual project/build manifests, contributor guidance, tests, and every applicable existing `AGENTS.md`. Identify exact commands from those declarations rather than inventing conventional commands.

Build a delta table before writing:

| Directory | Local decision, convention, or command not already inherited | Evidence paths | Canonical link |
|-----------|---------------------------------------------------------------|----------------|----------------|
| `src/worker` | Ordered shutdown and its local test command | `src/worker/*`, package script | relevant source/contributor document |

Skip self-explanatory directories, thin wrappers, assets, generated output, and directories whose only description repeats the parent. Do not create one file per directory or use file count as the criterion. If no real local delta exists, create nothing.

## 2. Generate Small Deltas and Canonical Links

Root context may establish project-wide purpose and declared workflows. A child file contains only local exceptions, decisions, non-obvious invariants, and local commands, each backed by inspected evidence.

Prefer **canonical links** such as `[Release policy](../../CONTRIBUTING.md#release)` over copied prose. Link to the authoritative source instead of duplicating parent instructions, long API lists, architecture narratives, or release rules. Every referenced path must exist and remain inside the project.

**Preserve existing AGENTS.md files by default.** Treat their contents as user work. Show proposed additions or a unified diff and obtain approval before changing one; never silently overwrite, reformat, or delete it. New files should also stay within the user's requested scope. When an existing file is retained, include its bytes in inherited-context budget calculations even if it is not a generated manifest entry.

## 3. Record a Deterministic Manifest

Store generation metadata in `.omagents/init-deep/manifest.json`; this is a validation manifest, not a work queue. Use schema version 1:

```json
{
  "schemaVersion": 1,
  "contextBudgetBytes": 12000,
  "files": [
    {
      "path": "AGENTS.md",
      "sha256": "<generated-file-sha256>",
      "sources": [
        { "path": "package.json", "kind": "file", "sha256": "<source-sha256>" }
      ]
    },
    {
      "path": "src/AGENTS.md",
      "sha256": "<generated-file-sha256>",
      "sources": [
        { "path": "src/index.js", "kind": "file", "sha256": "<source-sha256>" },
        { "path": "src", "kind": "listing", "sha256": "<directory-listing-sha256>" }
      ]
    }
  ],
  "validationCommands": [
    { "cwd": ".", "argv": ["node", "scripts/check-context.js", "--help"], "timeoutMs": 30000 }
  ]
}
```

Use the project's declared aggregate budget; the example number is illustrative, not a universal default. Record only generated outputs in `files`, with raw-byte SHA-256 hashes. Record every source whose change can invalidate a claim. `file` hashes cover exact bytes. `listing` hashes cover the sorted immediate entry names and types, excluding `AGENTS.md`, `.git`, and the root `.omagents` metadata directory; add listings at the relevant depths when structural changes matter.

The bundled helper computes compatible fingerprints without host-specific search tools. Resolve `<skill-dir>` to this loaded skill's absolute packaged directory; never substitute the project's cwd-relative `scripts/` directory (Core-rendered hosts receive the absolute path directly):

```bash
node <skill-dir>/scripts/init-deep.js fingerprint . package.json
node <skill-dir>/scripts/init-deep.js fingerprint . src
```

Validate all manifest paths as project-relative paths without parent traversal or symlink escape. Validate commands against actual project declarations. `validationCommands` contains only safe, local/offline, non-mutating checks with explicit argv and cwd—never network, install, commit, tag, push, branch rewrite, version, deploy, or publish operations. Use no shell interpolation. Each command may declare an expected exit code and a timeout up to 120000 ms. On Windows, `npm`, `npx`, `pnpm`, and `yarn` (including their `.cmd` names) are resolved to JavaScript CLI entries and run as exact argv through the current Node executable with `shell: false`; an unresolved CLI is an actionable validation error. The checker never spawns a `.cmd` shim.

## 4. Budget the Aggregate Rendered Context

A per-file line/byte cap is insufficient. At every deepest directory containing a generated or preserved/unmanaged `AGENTS.md` candidate leaf on each branch, calculate the **aggregate rendered-context budget** as the sum of UTF-8 bytes in every applicable `AGENTS.md` from the project root through that directory. Include preserved/unmanaged inherited files as well as generated files, including a generated root with a preserved child and manifests with no generated files.

For example, `AGENTS.md` + `src/AGENTS.md` + `src/worker/AGENTS.md` is one inherited chain evaluated at `src/worker`; sibling branches are evaluated separately. Keep every chain within `contextBudgetBytes`. If a chain is too large, remove duplication and replace prose with canonical links rather than merely shrinking the deepest file or raising the budget automatically.

## 5. Check Staleness and Validity

Run the deterministic checker from the project root:

```bash
node <skill-dir>/scripts/init-deep.js --check .
```

Add `--json` for stable machine-readable output. The checker performs no LLM work, regeneration, dependency installation, network request, or file rewrite. It:

1. validates manifest structure, project-contained paths, generated-output hashes, source/listing hashes, and local inline/reference-style Markdown links and definitions (including escaped destinations), rejecting malformed or undefined references;
2. evaluates root-to-deepest generated or preserved/unmanaged candidate-leaf inherited byte budgets;
3. only when all static checks pass, runs each declared validation command once with `shell: false`, the declared timeout, and no LLM retry.

Exit codes are `0` for fresh/valid, `1` for stale or invalid state (including a failed validation command), and `2` for CLI usage errors. `--help` and `-h` are standalone flags: either alone prints usage and exits `0`, while unsupported dash-prefixed arguments to `--check` or `fingerprint` are usage errors even when help is also present. A dash-prefixed fingerprint operand or kind is rejected as an unsupported option before path or kind handling. Output distinguishes `modified-output`, `stale-source`, `missing-link`, `invalid-link`, `invalid-path`, `context-budget`, and `validation-command` findings. A stale source or edited output suppresses validation-command execution.

Run `--check` after generation and whenever relevant sources or inherited context change. On staleness, preserve local edits, inspect evidence, show a diff, and regenerate only with the required approval. Never turn findings into a retry queue.

## Rules

- Generate only evidence-backed local deltas; skip directories with no delta.
- Link to canonical sources rather than copying inherited or authoritative prose.
- Preserve existing files by default and review diffs before modifications.
- Validate referenced paths and commands against actual files/manifests.
- Budget the entire inherited chain at each deepest directory, not just individual files.
- Keep `init-deep --check` deterministic, single-attempt, and independent of host-optional search tools.
