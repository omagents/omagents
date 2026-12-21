# Skill-routing corpus and observation evidence

`cases.json` declares semantic routing expectations. The committed test,
`tests/skill-routing-corpus.test.js`, checks corpus shape and valid live skill IDs
only. It does not invoke a model, observe skill selection, or prove that a skill
body or tool was used. A passing corpus test is corpus validation, never
model-routing evidence.

The Chinese Office prompts are evaluation fixtures only. They do not require
localized skill descriptions, language-specific catalog entries, or runtime
language branches. The explicit `python-structured-spreadsheet` case remains a
valid Python/openpyxl request alongside the Office cases.

## Behavioral observations

Keep each replay's raw events and observation under ignored
`.omagents/skill-routing/<baseline-id>/` storage. Only these actual observations
are behavioral evidence; do not commit them as corpus declarations. For
Core-content experiments on Pi, isolate the Pi config directory, session
directory, and home beneath that ignored worktree storage so a user-level skill
cannot replace the bytes under test. Do not delete, overwrite, or synchronize
user skills or materialized caches.

Use one fresh session per replay, with a distinct session ID and no resume or
continuation. Replay the exact prompt from `cases.json`. Keep the same host,
host version, provider/model, and relevant reasoning settings for `before` and
`after` observations so they are comparable.

Record one JSON object per replay with exactly this evidence surface:

```json
{
  "phase": "before",
  "host": "pi",
  "model": "provider/model-id",
  "sessionId": "fresh-session-id",
  "promptId": "zh-office-surgical-edit",
  "probeType": "natural",
  "completion": "completed",
  "incompleteReason": null,
  "catalogSha256": "<64 lowercase hex characters>",
  "policySha256": "<64 lowercase hex characters>",
  "loadedSkills": [
    {
      "id": "officecli",
      "path": "/absolute/active/SKILL.md",
      "sha256": "<64 lowercase hex characters>"
    }
  ],
  "toolCalls": [{ "name": "read", "argvRedacted": { "path": "<redacted>" } }],
  "outcome": "matched"
}
```

- `phase` is `before` or `after`.
- `probeType` is `natural` for the exact prompt without routing-only instructions,
  or `explicit` when the user explicitly selects a skill or requests a
  routing-only probe. Never pool these different evidence classes.
- `completion` is `completed` only when the observation reaches a classifiable
  routing outcome, or `incomplete` after a timeout, abort, or missing required
  evidence. `incompleteReason` is `null` for a completed attempt and a concise,
  explicit reason for an incomplete one. An incomplete attempt has `outcome` set to
  `null`; it never receives a guessed terminal outcome.
- `outcome` is `matched`, `wrong_skill`, `not_selected`, `body_not_loaded`, or
  `tool_bypassed` for a completed attempt, classified from observed events
  rather than assistant prose.
- Preserve the raw events and observation record for every attempt, including
  timeouts and other incomplete attempts. The incomplete reason and all raw
  evidence already captured stay in the same ignored evidence directory; never
  silently discard a failed or timed-out replay.
- Accordingly, incomplete attempts are excluded from matched counts. Report
  attempted, completed, incomplete, and matched totals; natural and explicit results are reported separately,
  including any rates and their denominators.
  An incomplete attempt remains visible in the attempt totals and is never
  counted as matched.
- Historical observations that predate these fields keep their original
  limitations. They may enter a new assessment only with an inseparable per-attempt sidecar
  that supplies the same probe/completion semantics and
  incomplete reasons; otherwise they are historical context, not eligible for
  new matched aggregates. Do not silently reclassify or pool them.
- `argvRedacted` preserves only non-sensitive argument structure; redact paths,
  commands, content, credentials, and other string values. Raw event files stay
  in the same ignored local evidence directory.
- `loadedSkills` comes from actual skill-body loads. Record the active absolute
  path and hash for every body loaded, including any winning user or project
  override. A final response that merely names a skill is not a body load.

Compute hashes as follows:

- `catalogSha256`: SHA-256 over the UTF-8 bytes of `JSON.stringify` applied to
  the live `[{ id, description }]` entries, sorted by `id`, with no added
  whitespace. Obtain the entries from the catalog actually exposed in the
  replay, not from `cases.json` or an expected catalog.
- `policySha256`: SHA-256 over the exact UTF-8 bytes of the resident
  `SKILL_ROUTING_POLICY` string used for the replay, with no added newline.
- each loaded skill's `sha256`: SHA-256 over the exact raw bytes of the active
  `SKILL.md` at `path`.

Capture the current Pi doctor skills result, including `cachedCount` and
`overriddenIds`, and separately record the active user `officecli` path and
SHA-256 when present. This is source diagnosis only. A doctor warning, an
available skill ID, a cached skill count, or a matching description does not
prove model selection, body loading, or tool use.

If the original incident is not reproduced, record root cause `unknown` and
classify subsequent work as preventive hardening. Do not convert a static corpus
pass, a successful body load, or a structural Office validation into a claim
about editing behavior or a causal incident fix.
