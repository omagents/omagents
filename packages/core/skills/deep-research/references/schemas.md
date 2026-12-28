# Data schemas

## Evidence

Each assignment's canonical evidence is exactly one JSON object written to its dispatch `output_path`. `task_id`, `item_id`, `type`, and ordered `field_ids` must match the selected plan task. Every usable finding needs an original `source`, `url`, `file`, or `repo` and at least one non-uncertain requested `field_data` value.

Children normally author only a compact payload (`findings`, `gaps`, optional `outcome`; no task identity) and run `deep_research.py evidence <task-id> --input <payload> --complete --search-calls <n> --fetch-calls <n> --elapsed-seconds <n>`. The helper derives `type`, `task_id`, `item_id`, `field_ids`, `focus`, and `iteration` from the plan, merges usage flags, validates against the selected task, and writes the canonical object during completion. Payloads carrying derived metadata keys fail closed. The canonical object below remains the complete storage/ingestion contract.

```json
{
  "type": "web",
  "task_id": "task-1",
  "item_id": "item-1",
  "field_ids": ["field-1"],
  "focus": "Research focus",
  "iteration": 0,
  "findings": [
    {
      "source": "https://example.com/primary",
      "title": "Primary documentation",
      "published_date": "2026-01-01",
      "field_data": {"field-1": "Source-backed value"},
      "summary": "Evidence summary",
      "key_quotes": [],
      "relevance": "high",
      "uncertain": false
    }
  ],
  "usage": {"search_calls": 1, "fetch_calls": 1, "elapsed_seconds": 12},
  "gaps": []
}
```

New mode plans require `usage`. Search/fetch counts are non-Boolean integers; elapsed seconds are finite non-negative numbers. Every value must fit within `plan.config.budgets`, with oversized integers compared without float conversion, and distinct sources must not exceed `max_sources`. All plan, task, item, and field IDs are nonblank strings; numeric and unhashable identities fail closed.

## Explicit no evidence

Empty `findings` is valid only with this complete outcome. It never marks a field covered:

```json
{
  "type": "web",
  "task_id": "task-1",
  "item_id": "item-1",
  "field_ids": ["field-1"],
  "findings": [],
  "outcome": {
    "status": "no_evidence",
    "attempted_queries": ["exact query attempted"],
    "reason": "Why the attempts produced no usable evidence"
  },
  "usage": {"search_calls": 1, "fetch_calls": 0, "elapsed_seconds": 8},
  "gaps": ["Requested field remains unverified"]
}
```

Do not combine `no_evidence` with finding entries. Do not use missing sources, empty `field_data`, or uncertain-only values as a completed substitute.

## Ingestion

`deep_research.py complete <task-id> --workspace <dir>` reads canonical evidence. Add `--dispatch-id <id>` for lease correlation and either `--input <file>` or `--stdin` for deterministic external ingestion. `deep_research.py evidence <task-id> --input <payload> [--complete]` composes and validates canonical evidence from a compact payload; `--complete` additionally promotes it and finalizes the lease atomically. All lease/queue checks precede canonical promotion; exact input bytes are persisted in a content-addressed last-good snapshot, and the queue records their SHA-256 digest before the lease finalizes. A later write failure restores the previous evidence, queue, and lease bytes. After process death, queue-completed/lease-pending state reconciles only from the committed digest/snapshot; a canonical file is never compared to itself to authorize an A→B retry or completed↔no_evidence flip. Genuine pre-digest queue commits receive a one-time snapshot binding.

## Dispatch leases

New runs store `state/dispatch_leases.json` (legacy workspaces keep `dispatch_leases.json` beside their original state):

```json
{
  "version": 1,
  "run_id": "topic-12345678",
  "leases": {
    "task-1": {
      "task_id": "task-1",
      "attempt": 1,
      "dispatch_id": "topic-12345678:<unique>",
      "dispatched_at": "2026-01-01T00:00:00+00:00",
      "outcome": "pending",
      "job_id": null,
      "history": []
    }
  }
}
```

Requeue archives the old attempt with its terminal outcome/reason and native job ID, then permits a fresh dispatch identity. Completion outcomes are `completed` and `no_evidence`; neither can be requeued as failed work.

## Parent semantic review

Optional `artifacts/semantic_review.json`:

```json
{
  "summary": "Parent-model synthesis judgment",
  "conflicts": [],
  "source_independence": [],
  "additional_gaps": []
}
```

The three dimensions must be arrays and `summary` a string. These are model judgments, not deterministic audit findings.

## Report manifest and audits

`state/report_manifest.json` records `run_id`, project root, the evidence fingerprint (run ID + exact plan hash + complete ordinary-evidence hashes), required section headings, exact SVG `chart_blocks`, exact citation ID-to-source mappings, and stable item/field/statement citation identities. `artifacts/audit_report.json` is the pre-synthesis evidence audit carrying that same fingerprint. `artifacts/final_audit_report.json` validates visible final Markdown after optional polishing, rejects malformed/unregistered/relocated citations, and stores SHA-256 hashes of the report and manifest plus the evidence fingerprint. Uncertain entries are not registered or counted as rendered coverage; mixed usable and uncertain evidence can pass honestly. New-layout packaging requires passing fresh evidence and narrative audits whose IDs, fingerprints, and hashes match current inputs; stale audits are rejected, while legacy package compatibility is unchanged.
