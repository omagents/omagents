---
name: pre-publish-review
description: "Use when asked for a pre-publish or release-readiness check using declared project gates and a side-effect-free publication plan. Not for general completion evidence before a commit or PR (verification-before-completion); never publish without explicit authorization."
---

# Pre-Publish Review: Invoke the Project's Real Gates

This skill is a thin wrapper around project-declared release automation. It does not define a second, weaker release policy. "Ready to publish", a successful merge, and a publication plan are not authorization to publish.

## 1. Identify the Project and Its Declared Workflow

Confirm the project root and read its package/build manifests, CI configuration, release scripts, and contributor/release documentation. Select the repository's own declared release gate and publication workflow; preserve its required order and environment. Do not substitute a generic version/changelog/test/docs checklist assembled by the model.

Do not create a task queue or subagents for release checks. The release automation owns check selection, retries, timeouts, cleanliness requirements, artifact inspection, and registry policy.

## 2. OmAgents Repository

When the root is this OmAgents monorepo (the private workspace with `scripts/check-release.js` and `scripts/publish-all.js`), run the complete declared gate from the root:

```bash
npm run release:check
```

This is the authoritative build/test/pack/packed-install/browser release gate configured by the project. Do not replace it with isolated tests, claim success from a subset, or bypass its clean-tree requirement for a publication decision.

After that gate passes, inspect the side-effect-free publication plan:

```bash
node scripts/publish-all.js
```

Without `--execute`, this command prints a plan only; it does not publish. Report the gate result, planned package order/versions, any remaining release authorization, and the fact that nothing was published.

Actual publication is a separate operation. Only a separate, explicit user instruction to publish the inspected artifacts can authorize:

```bash
node scripts/publish-all.js --execute
```

Never add `--execute` because the user asked for a review, said the project was ready, approved a merge, or supplied a version. The executable publication workflow rechecks its own gates and artifact/registry preconditions; do not invoke direct per-package `npm publish` commands around it.

## 3. Other Projects

Run the exact checks and release-plan command declared by that project's CI/release workflow. Examples of sources of truth include a package manifest's `release:check`/release scripts, a just/task runner target, a CI workflow, or documented release tooling. Use the project's chosen package manager and working directory rather than translating to npm by habit.

- If the project declares only a verification gate, run it and stop before release.
- If it declares a dry-run/plan mode, use that mode and identify it as non-publishing.
- If no release gate is declared, report that release readiness is undefined and ask the user to designate the authoritative workflow. Do not invent a weaker checklist and then label the project publishable.
- Any actual release, tag, version mutation, registry publish, or deployment requires its own explicit authorization and the project's declared command.

## 4. Failure and Reporting

A deterministic failure is a failed gate, not a task to retry with altered wording. Stop the publication path, report the exact command, exit status, and relevant failure output, and fix the underlying cause only when requested. After a fix, rerun the complete declared gate as required by the project. Follow only retry behavior already implemented by the release automation; never convert failures into an LLM retry queue.

Distinguish these outcomes in the final report:

- `gate passed` / `gate failed`;
- `publication plan inspected` / `no plan available`;
- `not published` / `published only under explicit authorization`, with readback evidence from the declared workflow.

Never infer registry publication, a tag, or a GitHub release from a plan or merge.
