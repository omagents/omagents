# Storage and resume

`--workspace` is the **public deliverable directory** only: `report.md`, optional promoted Markdown files, and generated `README.md`. New runs require a separate child workspace such as `research/topic`; a workspace containing internal run/loop storage (including the project root) is rejected before writes.

New internal state lives under the invocation project root:

```text
.omagents/
  deep-research/<run-id>/
    plan.json
    pre_research.json
    pre_research_curated.json       # optional explicit input
    findings/                       # canonical task evidence
    pre_findings/                   # optional discovery evidence
    artifacts/                      # retained rebuildable derivatives
      findings_merged.json
      gap_report.json
      audit_report.json
      semantic_review.json          # optional parent-model judgments
      report_raw.md                 # only with optional polishing
      final_audit_report.json
      package.json
    state/
      orchestration_state.json
      pre_research_state.json
      dispatch_leases.json
      report_manifest.json
      evidence/                    # content-addressed last-good main/pre snapshots
    logs/provenance.jsonl
  loops/
    deep-research-<run-id>/tasks.json
    deep-research-pre-<run-id>/tasks.json
```

The run ID is `<slug>-<digest>`. For the digest, resolve the workspace physically, take its path relative to the resolved project root when possible (otherwise the absolute path), encode with POSIX separators, SHA-256 that UTF-8 value, and take eight lowercase hex characters. Slugs use NFKD normalization, ASCII removal, lowercase, and non-alphanumeric runs replaced by hyphens (`research` fallback). This preserves identity across relocation and separates same-named workspaces.

Dispatch JSON supplies absolute `findings_dir`, `pre_findings_dir`, `output_path`, `output_path_quoted`, `shell`, and structured `resume_command`. Use those values rather than reconstructing paths. `legacy_resume_command` is compatibility metadata only.

Cross-run evidence reuse is explicit input, never shared writable evidence. Topic-specific drafts stay in internal `artifacts/`; promote a finished document by writing it to the public workspace, and the next `package` indexes it without rewriting content.

## Resume and legacy safety

Always resume the same project root/workspace with `deep_research.py run-all --resume --workspace <dir>`. Missing or mismatched checkpoints fail instead of creating replacement runs. New-run-only query/template/mode/discovery/polish/source-selection/grouping flags are rejected with `--resume`, never silently ignored. Queue keys and evidence remain run-scoped. Pending dispatch leases wait for authoritative outcomes; only explicit terminal requeue creates a new attempt. Queue-completed/lease-pending recovery uses the committed evidence digest and last-good snapshot, while unresolved active leases block report/package stages.

Genuine legacy workspaces retain their original files and unnamespaced `deep-research` / `deep-research-pre` queue keys. Resume them in place; never migrate, reset, or delete them automatically. Legacy report/package readers retain their original root/artifact fallbacks.
