# Optional report polish

Rewrite only for clarity and coherence. The generated report and `state/report_manifest.json` are the evidence boundary; polishing is optional and must not change research meaning.

## Inputs

- Raw report path supplied in the `polish_report` action
- Plan context supplied in that action
- Manifest path supplied in that action

## Required preservation

1. Keep every inline `[S#]` citation and its definition under `## Sources` attached to the same claim/source.
2. Keep every manifest-required section heading and every evidence item/field heading in its original position; each evidence statement retains its exact assigned citation set, and each field retains exactly the union of its statement citation IDs.
3. Keep every manifest SVG `chart_blocks` entry exactly unchanged.
4. Keep explicit `_No source-backed data_` statements and open gaps visible; never turn missing evidence into a conclusion.
5. Do not add claims, sources, citations, conflicts, or independence judgments that are absent from evidence and parent semantic review.
6. Use the plan's configured language and keep comparison cells concise.

Merge repeated prose where it improves readability, but preserve complementary statements and their individual citations. Different wording is not automatically a conflict. The parent model may record semantic conflicts, source independence, and additional gaps in `artifacts/semantic_review.json`; deterministic code does not infer them.

## Finish

Overwrite the supplied public `report.md`, leave the raw backup unchanged, then run the supplied resume command. The pipeline performs the final citation, required-section, chart-block, and checkpoint audit. Do not package or claim completion unless that audit passes.
