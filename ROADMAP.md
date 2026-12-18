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
2. **Infrastructure, not mandatory methodology.** Guided routing may help selection, but direct native tool use remains the default and users choose their own workflow.
3. **Do not duplicate the host.** Use native lifecycle, cancellation, MCP, UI, and LSP facilities where provided; use codegraph through MCP and AST-aware tooling with a grep fallback.
4. **Require evidence for claims.** Actual child or host outcomes determine execution state. Source-backed findings, explicit `no_evidence`, deterministic audits, and preserved verification logs matter more than plausible prose.
5. **Pin and verify integrations.** Dependency and compatibility changes require tests against the real supported surface and the applicable unit, packed-install, cross-platform, and browser gates.

## Evidence-Driven Next Milestones

Candidates below are prioritized by reproduced user problems and implementation evidence, not by feature count.

- **Released-host compatibility:** audit changes to OpenCode, Codex, DSH, Pi, and Superpowers against released behavior; pin regressions and broaden declared ranges only after exercising the added versions.
- **Recovery and delivery confidence:** strengthen restart, cancellation, reconnect, duplicate-event, and degraded-storage coverage using authoritative outcomes. Do not substitute inactivity heuristics or exactly-once claims for host evidence.
- **Adaptive research quality:** evaluate `auto`/`quick`/`standard`/`deep` routing, hard-budget enforcement, conditional discovery/currency, lease-safe resume, evidence validation, and pre/final audits with resumable fixtures before changing defaults.
- **Verification at the change boundary:** expand behavior-focused tests and fail-closed checks for code-maintenance workflows; lint-only evidence is not enough for behavior-preservation claims.
- **Installation and operator experience:** use issue and doctor/health evidence to simplify setup, diagnostics, and recovery while keeping all five README languages and packed artifacts synchronized.
