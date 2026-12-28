---
name: deep-research
description: "Use when a request needs a cited research report with bounded quick, standard, or deep investigation and resumable evidence."
---

# Deep Research

Produce a cited Markdown report without unbounded fanout or false coverage. The CLI owns planning, budgets, evidence validation, leases, deterministic audits, citations, and checkpoints. The parent model owns source selection, semantic conflicts, source independence, and additional gap judgments.

## Route the request

| Mode | Use for | Execution |
|------|---------|-----------|
| `quick` | A bounded fact or narrow question | One lead, one item/task, no landscape fanout, no gap round |
| `standard` | Normal cited research | Model-selected items within hard item/source/child/search/fetch/time caps |
| `deep` | Broad or explicitly multi-round work | Durable run-scoped queue and bounded deterministic gap rounds |

`--mode auto` selects quick only for explicit `quick`/`brief`/`simple`/`fact[-\s]?check` requests, deep for explicit `deep dive`/`exhaustive`/`comprehensive`/`multi[-\s]round`/`full research` requests, and standard otherwise. Landscape discovery and current-year filtering run only when the query requires discovery or currency. `--discover` forces discovery; `--skip-pre-research` suppresses it.

## Start and resume

Run from the project root with a separate public child workspace:

```bash
deep_research.py run-all --query "Research topic" --mode standard --workspace research/topic
deep_research.py run-all --resume --workspace research/topic
```

When the query needs explicit items or fields, author one small plan brief JSON
(`query`, `template`, `mode`, `items`, `fields`, optional config overrides) and
pass it once instead of repeatedly editing plans:

```bash
deep_research.py plan --brief brief.json --workspace research/topic
deep_research.py run-all --brief brief.json --workspace research/topic --skip-pre-research
```

Use `deep_research.py --help`, `deep_research.py plan --help`, `deep_research.py run-all --help`, `deep_research.py evidence --help`, and `deep_research.py complete --help` for the full CLI. Python 3.11+ and Jinja2 are required; see `agents-python-tools` for the interpreter.

## Provider routes

`OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty), `exa`, `keenable`, or `youcom`. Auto uses the local stdio `websearch` Search MCP Proxy; explicit providers use only their direct route.

| Provider | OpenCode V1 tools (other hosts are mapped during rendering) |
|----------|-------------------------------------------------------------|
| Auto Proxy | `websearch_search`, `websearch_fetch` |
| Exa | `websearch_web_search_exa`, `webfetch` |
| Keenable | `keenable_search_web_pages`, `keenable_fetch_page_content` |
| You.com | `youdotcom_you-search`, `youdotcom_you-extract` |
| GitHub / codegraph | `github_search_code`, `codegraph_codegraph_explore` |

See `references/routes.md` for host mappings, fallback eligibility, evidence metadata, and disclosure tradeoffs.

## Translate structured actions

- `dispatch_subagent` / `dispatch_subagents_batch`: for each child, select `prompts["opencode-v1"]`, `prompts["opencode-v2"]`, or `prompts["codex"]` for the current explicit host. Each prompt contains only that host's tools. `prompt` is only the OpenCode V1 compatibility fallback.
- `pre_research_search`: select the matching entry in `instructions`; `instruction` is only the V1 fallback.
- Delegate with `task(background: true)` and independent entries concurrently. Do not pass irrelevant host tools into a child prompt.
- When the host returns a job ID, attach it with `deep_research.py bind <task-id> --workspace <dir> --dispatch-id <id> --job-id <job>`. The native Job Board remains the execution authority.
- `awaiting_dispatches`: do not redispatch. Inspect actual native outcomes; inactivity is not completion.
- `polish_report`: optional. Preserve citations, required sections, and every chart block, then resume.

Every child writes and completes its own evidence with the embedded absolute command. Preferred authoring is a compact payload (`findings`, `gaps`, optional `outcome`) plus `deep_research.py evidence <task-id> --workspace <dir> --input <payload> --dispatch-id <id> --complete --search-calls <n> --fetch-calls <n> --elapsed-seconds <n>`; the helper derives task identity from the plan, validates before touching canonical files, and completes the lease. Canonical full-object authoring still works through the embedded `complete` command. The parent may also ingest with `complete --input <file>` or `complete --stdin`. A task completes only with a source-backed usable finding or an explicit `no_evidence` record containing attempted queries and a reason.

After an observed `failed`, `interrupted`, or `cancelled` native outcome, explicitly authorize another attempt:

```bash
deep_research.py requeue <task-id> --workspace <dir> \
  --dispatch-id <id> --outcome interrupted --reason "Native Job Board reported interrupted"
```

## Pipeline and evidence rules

1. Plan within mode budgets; `items_per_agent` groups assignments without merging queue/evidence identities.
2. Lease and dispatch bounded work; validate and atomically ingest evidence.
3. Run deterministic gap analysis and merge.
4. **Audit evidence before synthesis.** Record optional parent semantic judgments in `artifacts/semantic_review.json`.
5. Synthesize stable `[S#]` citations and a section/chart manifest; optionally polish.
6. Validate final citations, required sections, chart blocks, and checkpoint identity before packaging.

Never treat empty findings as coverage, infer success from inactivity, call different prose a deterministic conflict, or bypass the final audit.

## References

- `references/workflow.md` — modes, exact budgets, actions, resume/requeue, and audit order
- `references/schemas.md` — evidence, usage, `no_evidence`, leases, semantic review, and manifests
- `references/storage.md` — public/internal separation, run IDs, durable paths, and legacy resume
- `references/routes.md` — provider × host tools and Search Proxy disclosure/routing
- `templates/` — actual Jinja report templates; there is no repository-root `templates/` directory
