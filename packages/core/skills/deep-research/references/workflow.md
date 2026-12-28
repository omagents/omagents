# Research workflow

## Hard mode budgets

All caps are positive integers in `plan.config.budgets`; `max_seconds` is per evidence assignment. `max_children` bounds concurrent children, and `max_tasks` bounds total planned tasks across all rounds. Source, search, fetch, and elapsed usage are validated on ingestion.

| Budget | quick | standard | deep |
|--------|-------|----------|------|
| `max_items` | 1 | 6 | 24 |
| `max_sources` per task | 2 | 4 | 8 |
| `max_children` | 1 | 3 | 6 |
| `max_tasks` | 1 | 6 | 24 |
| `max_search_calls` per task | 3 | 8 | 16 |
| `max_fetch_calls` per task | 2 | 6 | 12 |
| `max_seconds` per task | 300 | 1800 | 7200 |
| Default gap rounds | 0 | 1 | 3 |

`batch_size <= max_children`. `items_per_agent` lets one child handle several item assignments while retaining separate task IDs, output files, validation, usage limits, and completion transitions. One item/source type produces one task covering all requested fields, not separate required/optional tasks. Default planning uses only `websearch`; explicitly opt into `github` and/or `codegraph` when needed. New runs can hand `--search-tools` and `--items-per-agent` through `run-all`; these and other new-run-only flags are rejected with `--resume` instead of being ignored.

`--mode auto` uses quick for explicit quick/brief/simple/fact-check requests, deep for explicit deep-dive/deep dive/exhaustive/comprehensive/multi-round/full research requests, and standard otherwise. Direct `--mode quick|standard|deep` always wins.

## Plan briefs

A plan brief is one small JSON object for a new run: `query` (required), optional `context`, `template`, `mode`, `max_research_loops`, `batch_size`, `items_per_agent`, `search_tools`, `language`, `budgets`, `items`, `fields`, and `objectives`. Items and fields may omit `id` (stable `item-N`/`field-N` IDs are assigned); `items` may not exceed the selected mode's `max_items`/`max_tasks`. Unknown keys fail closed. `plan --brief brief.json` writes one validated plan, and `run-all --brief brief.json` carries the same brief through discovery/planning without repeated plan JSON edits. Brief-only flags conflict with `--query`/`--template`/`--mode`/`--search-tools`/`--items-per-agent` and with `--resume`.

## Discovery and currency

Landscape discovery is not a mandatory fanout phase. It runs only for landscape/ecosystem/market/compare/alternative/top/best/state-of queries or currency queries (current/latest/recent/newest/today/this-year/this year/release/version/explicit year). Quick skips only automatic discovery: explicit quick `--discover` is allowed, while `--skip-pre-research` suppresses automatic discovery and conflicts with `--discover`.

Current-year search guidance follows the same currency predicate. Stable historical or architectural questions do not get an automatic year filter.

## Structured action loop

1. **Planning** writes internal `plan.json` and initializes `deep-research-<run-id>`.
2. **Dispatch** emits bounded children with `dispatch_id`, per-task `attempt`, `dispatched_at`, and `job_id: null`. Select only the current host's entry in `prompts` (or `instructions` for discovery).
3. **Bind** attaches a host Job Board ID to the lease when supplied. The host remains authoritative for execution.
4. **Early resume** emits `awaiting_dispatches` with the existing lease and task metadata, never a duplicate prompt. No timeout or inactivity heuristic changes that state.
5. **Completion** validates canonical evidence or `complete --input/--stdin`, preserves its exact bytes in a content-addressed last-good snapshot, and commits the queue outcome and SHA-256 digest before finalizing the lease. Children normally write the compact payload and call `evidence <task-id> --input <payload> --complete --search-calls <n> --fetch-calls <n> --elapsed-seconds <n>`, which derives task identity from the plan, rejects missing/over-budget usage, writes canonical evidence, and completes the lease in one step. Queue-completed/lease-pending interruptions reconcile from that committed record; unresolved active leases block dispatch drain, reporting, and packaging. `completed` requires a source-backed usable finding; `no_evidence` requires attempted queries and a reason.
6. **Terminal reconciliation** uses `requeue --outcome failed|interrupted|cancelled --reason ...` only after observing that native outcome; add `--pre` for a discovery child. The next dispatch gets a new dispatch ID and incremented attempt; the old job ID remains only in history.
7. **Gap/merge** validates evidence again, counts distinct source-backed coverage, and schedules only deterministic missing required-field tasks within round/task budgets. Low-confidence cells are marked for parent review, not automatically called semantic gaps.
8. **Evidence audit** checks schema, sources, coverage, and duplicate references before any report synthesis and binds the result to the run ID, exact plan bytes, and complete ordinary-evidence hashes. Invalid or stale audit input blocks synthesis; only the exact `merged.json` / `findings_merged.json` artifacts are excluded, never arbitrary `*_merged.json` names.
9. **Synthesis** rechecks that fingerprint before and after rendering, then emits `[S#]` citations and a report manifest containing the same fingerprint. Optional `--polish` pauses for narrative editing.
10. **Final audit** validates visible Markdown (never HTML comments or source-definition lines), exact statement/item/field citation sets, source definitions, required sections, exact chart blocks, and the matching evidence fingerprint/checkpoint/run ID. Packaging rechecks all of them.

## Parent-model review

The parent, not string comparison code, judges semantic conflicts, source independence, and additional gaps. Record those judgments in `artifacts/semantic_review.json` before synthesis when they affect the narrative. Never fabricate a conflict because two citations phrase compatible facts differently. Never infer independence from distinct URLs alone.

## CLI inspection

```bash
deep_research.py --help
deep_research.py run-all --help
deep_research.py plan --help
deep_research.py evidence --help
deep_research.py complete --help
deep_research.py bind --help
deep_research.py requeue --help
deep_research.py status --workspace research/topic
deep_research.py audit --workspace research/topic
deep_research.py audit --final --workspace research/topic
```
