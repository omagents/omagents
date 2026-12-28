---
name: deep-research
description: "Use when a Pi request needs a cited research report with bounded investigation, background subagents, and resumable evidence."
---

# Pi Deep Research

Use the Deep Research CLI for budgets, evidence, leases, audits, citations, and checkpoints. The parent model owns semantic conflict, independence, and additional-gap judgments. Pi's OmAgents Job Board owns child execution.

Resolve resources against this skill's absolute `<skill-dir>`. Use `<python>` from `agents-python-tools`; only Jinja2 is provisioned automatically.

```bash
<python> <skill-dir>/scripts/deep_research.py run-all \
  --query "Research topic" --mode standard --workspace research/topic
<python> <skill-dir>/scripts/deep_research.py run-all \
  --resume --workspace research/topic
```

For explicit items or fields, write one plan brief JSON and pass it once with
`plan --brief brief.json` or `run-all --brief brief.json`.

See `run-all --help`, `evidence --help`, and `complete --help` for all controls. Modes are `quick` (one lead/no automatic discovery fanout), `standard` (bounded independent work), and `deep` (durable bounded rounds). `--mode auto` is adaptive. Discovery/current-year filtering occurs only for discovery/currency queries unless `--discover` or `--skip-pre-research` overrides it.

## Native tools

`OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when unset or empty), `exa`, `keenable`, or `youcom`.

| Purpose | Pi tools |
|---------|----------|
| Auto web Proxy | `mcp__websearch__search`, `mcp__websearch__fetch` |
| Explicit Exa | `mcp__websearch__web_search_exa`, `mcp__websearch__web_fetch_exa` |
| Explicit Keenable | `mcp__keenable__search_web_pages`, `mcp__keenable__fetch_page_content` |
| Explicit You.com | `mcp__youdotcom__you-search`, `mcp__youdotcom__you-extract` |
| GitHub / codegraph | `mcp__github__search_code`, `mcp__codegraph__codegraph_explore` |
| Local code / output | `grep`, `find`, `ls`, `read`, `bash`, `write` |
| Waiting / status / cancellation | `wait_for_jobs`, `parallel_status`, `cancel_task`, `/ps` |

In auto, only the Proxy performs fallback. Eligible fallback may disclose a query or URL to Exa, Keenable, and You.com; choose an explicit provider to opt out.

## Translate actions

- For each `dispatch_subagent`, call OmAgents `subagent` with `description` and `dispatch.prompts.pi`; pass `cwd` only when supplied. Each call returns a Job Board ID immediately. Start independent children concurrently.
- For `pre_research_search`, use `instructions.pi`. The compatibility `prompt`/`instruction` fields are OpenCode V1 only.
- Bind the returned ID with `<python> <skill-dir>/scripts/deep_research.py bind <task-id> --workspace <dir> --dispatch-id <id> --job-id <job>`.
- `awaiting_dispatches` means wait for actual outcomes, never duplicate a lease or infer success from inactivity. After binding job IDs, call `wait_for_jobs` when the next research stage needs all results; in TUI you may instead end the turn and let wake-on-idle resume the workflow. Never use `sleep` to poll. `no-active` means continue the research workflow immediately, not another wait.
- Children write and complete their own assignments using embedded absolute commands. Preferred authoring is the embedded compact-payload `evidence ... --complete --search-calls <n> --fetch-calls <n> --elapsed-seconds <n>` command; it derives task identity, validates, writes canonical evidence, and completes the lease in one step. Use `complete --input` or `complete --stdin` for parent-side canonical ingestion.
- After a proven failed/interrupted/cancelled outcome, call `requeue` with that outcome and reason to authorize a new attempt. A cancelled child is never completed evidence.

Run deterministic evidence audit before synthesis. Optionally record parent judgments in `artifacts/semantic_review.json`, optionally polish with `--polish`, and pass the final citation/section/chart/checkpoint audit before packaging.

## References

- `references/workflow.md` — budgets, actions, resume/requeue, and audit order
- `references/schemas.md` — evidence, usage, `no_evidence`, leases, and manifests
- `references/storage.md` — public/internal paths and run-scoped legacy-safe resume
- `references/routes.md` — provider routing and Proxy disclosure
