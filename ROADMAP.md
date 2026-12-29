# Roadmap

This roadmap describes the current architecture and evidence-driven candidates, not a promised version schedule. Release history and completed changes remain in [CHANGELOG.md](CHANGELOG.md).

## Current Architecture

- **Five aligned packages:** shared Core plus native adapters for OpenCode, Codex, DeepSeek Harness (DSH), and Pi. Host packages depend on Core, never on one another.
- **A focused catalog:** 16 OmAgents skills and 15 pinned Superpowers skills, rendered for each host. Native background execution, Job Board controls, diagnostics, LSP, and codegraph are capabilities rather than extra catalog entries.
- **Native by default:** host tools, subagents, and user interfaces remain authoritative. OmAgents adds no second agent loop, second LLM router, or mandatory methodology.
- **Deterministic where it counts:** code owns durable state, budgets, leases, validation, and declared verification commands. The model supplies source selection, semantic judgment, and narrative synthesis.
- **Capability without prompt sprawl:** compact guided routing and host-appropriate Board/state context stay small; full skill bodies and large MCP schemas load on demand where the host supports them.

## Design Principles

1. **Match the loop to the risk.** Small bounded tasks stay direct. Durable queues are reserved for Deep Research and explicitly validated large campaigns, not imposed on every skill.
2. **Infrastructure, not mandatory methodology.** Guided routing may help selection: coherent delegable work defaults to subagents, trivial bounded actions stay on native tools, and users choose their own workflow.
3. **Do not duplicate the host.** Use native lifecycle, cancellation, MCP, UI, and LSP facilities where provided; use codegraph through MCP and AST-aware tooling with a grep fallback.
4. **Require evidence for claims.** Actual child or host outcomes determine execution state. Source-backed findings, explicit `no_evidence`, deterministic audits, and preserved verification logs matter more than plausible prose.
5. **Pin and verify integrations.** Dependency and compatibility changes require tests against the real supported surface and the applicable unit, packed-install, cross-platform, and browser gates.

## Compatibility Windows

A host generation is **frozen** when upstream stops shipping it and its own installer starts offering the upgrade. A frozen generation keeps working through the compatibility bridge already in place, gains no new behavior, and has a published removal date that a test enforces.

| Host generation | Status | Evidence | Removal |
| :-------------- | :----- | :------- | :------ |
| **OpenCode 1.x** | Frozen | upstream `v1` branch head is `v1.19.6` (2026-11-17) with no commits since; that release ships the in-app upgrade prompt to OpenCode 2, which cannot load V1 plugin code | first release published on or after **2027-05-01**, enforced by `tests/opencode-v1-window.test.js` |

While a generation is frozen: no new V1-only features, no new V1-only tests beyond regression guards, and no half-removals (dropping the wiring while keeping the entry point makes 1.x users fail silently). Removal happens in one dedicated change that also updates the support matrix in all five READMEs.

## Evidence-Driven Next Milestones

Candidates below are prioritized by reproduced user problems and implementation evidence, not by feature count.

- **Released-host compatibility:** audit changes to OpenCode, Codex, DSH, Pi, and Superpowers against released behavior; pin regressions and broaden declared ranges only after exercising the added versions.
- **Recovery and delivery confidence:** strengthen restart, cancellation, reconnect, duplicate-event, and degraded-storage coverage using authoritative outcomes. Do not substitute inactivity heuristics or exactly-once claims for host evidence.
- **Adaptive research quality:** evaluate `auto`/`quick`/`standard`/`deep` routing, hard-budget enforcement, conditional discovery/currency, lease-safe resume, evidence validation, and pre/final audits with resumable fixtures before changing defaults.
- **Verification at the change boundary:** expand behavior-focused tests and fail-closed checks for code-maintenance workflows; lint-only evidence is not enough for behavior-preservation claims.
- **Installation and operator experience:** use issue and doctor/health evidence to simplify setup, diagnostics, and recovery while keeping all five README languages and packed artifacts synchronized.
