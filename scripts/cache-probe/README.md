# Cache probe

Disposable, test-only tooling for the OpenCode V2 prompt-cache experiment. It
measures, with a negative control, whether a part-level
`cache: { type: "ephemeral" }` hint on a plugin-injected **user message content
part** (the position Variant C uses) actually reaches the provider wire request
as `cache_control` — and proves the `cache_control` is attributable to the
manual hint rather than the provider's automatic `auto` policy. The files
here are **not** product code and must not be shipped, installed, or referenced
by any package manifest.

Gate 1 is **field-transport and attribution evidence only**: it shows the manual
`cache` hint is preserved on the outgoing wire request and is not explained by
the `auto` policy. It is **not** evidence of a cache hit, of any provider
caching behaviour, or of a mergeable optimization.

## Files

| File              | Role                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analyze.mjs`     | Pure analyzer (Task 1). Exports `classifyHint`, `normalizeUsage`, `runTotals`, `summarizeArms`, `evaluateGate`. No I/O, no network.                                                                                                                                                                                                                                                               |
| `loopback.mjs`    | Local Anthropic-Messages-compatible capture server (`startLoopback`). Records sanitized requests before responding with the minimal SSE stream the installed adapter needs to finish.                                                                                                                                                                                                             |
| `probe-plugin.js` | Disposable OpenCode V2 plugin (`{ id: "omagents-cache-probe", setup(ctx) }`) that appends a stable marked part plus a tail part to the last user message via `ctx.session.hook("context")`.                                                                                                                                                                                                       |
| `gate1.mjs`       | Gate 1 orchestrator. Runs **hinted** and **control** modes in isolated trees, then `classifyHint` over each capture set.                                                                                                                                                                                                                                                                          |
| `replay.mjs`      | Gate 2 (Task 3) deterministic sequence replay. `buildSequences`/`renderVariant`/`replayVariant` replay the five fixed C3 sequences through the exact `@opencode/ai` translation path; `--dry-run` and `--wire-check` modes assert the variant contract without touching a real provider. Also exports the AI usage parser, budget guard, token-equivalence/pairing helpers, and the Gate 1 guard. |

## Recorded host facts

```
opencode --version     → opencode v2.4.5
npm root -g            → /home/duanhongyi/.local/share/mise/installs/node/26.14.0/lib/node_modules
```

The host binary is a compiled standalone under the mise install
(`.../mise/installs/opencode/2.4.5/.../@opencode/cli/bin/opencode.exe`); the
`@opencode/ai` adapter is bundled into that binary rather than a separate
node_modules package. The readable request-translation source was obtained once
with `npm pack @opencode/ai@2.4.5` (recorded below) and unpacked at
`.omagents/cache-experiments/gate1/ai-package/unpacked/package/`. The relevant
proof points are:

- `dist/protocols/anthropic-messages.js` — lowers a part carrying
  `cache: { type: "ephemeral" }` to `cache_control: { type: "ephemeral" }`
  (`cacheControl`, capped at 4 breakpoints per request), and defines the SSE
  stream state machine: `message_start` → `content_block_start` →
  `content_block_delta` → `content_block_stop` → `message_delta` →
  `message_stop`.
- `dist/cache-policy.js` — `applyCachePolicy` marks the last tool, the
  **first and last system parts**, and the conversation tail (last text part of
  the last message) whenever the cache format is `anthropic`. A part placed on
  the end of `system` would be auto-marked as the last system boundary, which is
  why the probe targets a non-tail user-message part instead.
- `dist/providers/anthropic-compatible.js` — `x-api-key` auth,
  `requireBaseURL: true`, bindable to any Anthropic-compatible endpoint.
- `dist/route/framing.js` — `Framing.sseEvents(SSE_EVENTS)`: each event is a
  named SSE block (`event:` line + single-line `data:` JSON) terminated by a
  blank line.

The tarball is never added to a `package.json`; it only provides readable
source and a recorded integrity fingerprint:

```
@opencode/ai 2.4.5
sha256   3fc02ebc28a41e7a422d954c85bab1cf3fc1f54409d1bfc7112ab08e9fd0ac7b
sha512-  RgG3uVyOAbq2d3wzWb4zULydn6fke7iVuuAQyf+GdtnWFMItuwvXGYnhI5PDvH7xKQtrZyYPVPLY+ESnX78a5g==
```

## Provider wiring the harness relies on

OpenCode 2.4.5's current `providers` config (`Config.ProviderEncoded`) takes a
single `package` subpath plus a `settings` block, **not** the deprecated
`provider` field's `npm`/`api`/`options` shape. Gate 1 writes:

```json
{
  "providers": {
    "probe": {
      "package": "@opencode/ai/providers/anthropic-compatible",
      "settings": { "baseURL": "http://127.0.0.1:<port>/v1", "apiKey": "probe" },
      "models": { "probe-model": { "name": "Probe Model" } }
    }
  }
}
```

`baseURL` is the Anthropic `/v1` root; the Messages protocol appends
`/messages`, so the loopback sees `POST /v1/messages`. `apiKey` is the dummy
`"probe"` string and never a real credential.

## Two-mode attribution

The probe injects exactly two parts onto the **last user message's `content`**:

1. a stable part `"OMAGENTS_CACHE_PROBE_7f3c stable probe payload"` — carrying
   `cache: { type: "ephemeral" }` in hinted mode and nothing in control mode;
2. a plain tail part `"probe tail control"` with no hint.

Because the tail part follows the stable part, the stable part is **not** the
last text part of the message, so `auto`'s tail breakpoint lands on the tail
part, never on the stable part. The hint is therefore attributable:

- **hinted** mode: the stable block must carry `cache_control` (ours survived).
- **control** mode: the stable block must carry **no** `cache_control` while the
  tail block shows `auto`'s tail breakpoint (proving the earlier system-boundary
  false positive is gone and the manual hint is the only cause in hinted mode).

Mode is selected by the isolated child env var `OMAGENTS_CACHE_PROBE_HINT`
(`"0"` → control, anything else → hinted), read by the plugin.

The plugin is idempotent on replay: every `context` pass rebuilds the content
array to exactly one stale-marked + one tail part in that order, re-asserting
the hint if the host strips it.

## Reproduction

```bash
# one-time: obtain the readable @opencode/ai source (host is already installed)
mkdir -p .omagents/cache-experiments/gate1/ai-package
cd .omagents/cache-experiments/gate1/ai-package
npm pack @opencode/ai@2.4.5
mkdir -p unpacked && tar -xzf opencode-ai-2.4.5.tgz -C unpacked

# run the gate (two isolated HOME/XDG treatments, loopback provider, bounded timeout)
node scripts/cache-probe/gate1.mjs
```

`gate1.mjs` isolates `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`XDG_CACHE_HOME`, and `XDG_STATE_HOME` under
`.omagents/cache-experiments/gate1/{hint,control}/home/`, points one provider at
an ephemeral port loopback, installs the probe plugin through each isolated
config only, and runs both modes:

```
opencode run --standalone --model probe/probe-model "synthetic cache probe"
```

No real model is called. The probe's only configured provider is the loopback;
ambient credentials are stripped from the child environment and autoupdate is
disabled, and the probe itself makes no intentional outbound request. The child
process tree is killed on timeout or completion; the loopback port is
ephemeral and released on close.

Sanitized captures (`{ method, path, headers, body }`) are written to
`.omagents/cache-experiments/gate1/{hint,control}/captures/request-<n>.json`
before responses; `authorization`, `x-api-key`, `api-key`, and cookie headers
are replaced with `"[redacted]"`.

## Exit codes

| Code | Meaning                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Attributable: hinted `markedTextFound && cacheControlFound` AND control `markedTextFound && !cacheControlFound` (with the stable block not last). |
| `2`  | Hint stripped/ignored: hinted lacks `cache_control`, or the control also shows one, or the marked text is missing/misplaced.                      |
| `1`  | Harness failure (either mode did not complete against the loopback, no capture, or an internal error).                                            |

The JSON summary (also written to `gate1-result.json`) reports, per mode, the
host and AI package versions, capture path, request count, the
`markedTextFound`/`cacheControlFound` classification, the marked block's
`location` (role, message index, content index, total blocks, `isLastBlock`),
and the stable and tail block JSON.

## Gate 1 result

Both modes completed against the loopback (exit code `0`). These are recorded
host facts from a manual run on the author's machine: they are not reproducible
from a clean checkout without the one-time `@opencode/ai@2.4.5` install (see
below), and `gate1-result.json` is gitignored and intentionally not committed.

- **hinted**: `markedTextFound: true`, `cacheControlFound: true`. The stable
  block (content index 2 of 4, `isLastBlock: false`) carries
  `"cache_control": { "type": "ephemeral" }`; the tail block does not.
- **control**: `markedTextFound: true`, `cacheControlFound: false`. The stable
  block carries no `cache_control`; the tail block shows `auto`'s tail
  breakpoint.

The manual hint is **attributable**: on OpenCode 2.4.5 a part-level
`cache: { type: "ephemeral" }` on a non-tail user-message content part survives
the plugin `context` hook and the `anthropic-compatible` request lowering, and
is not explained by the `auto` policy. The manual-hint variant may proceed.

## Task 3: deterministic variant replay (`replay.mjs`)

Gate 2 needs real provider requests for A/B/C variants of five fixed synthetic
sequences (`no-board`, `board-update`, `board-remove`, `tool-append`,
`fresh-turn`, three requests each). `replay.mjs` is the disposable harness that
sends those requests through the **exact** `@opencode/ai@2.4.5` translation the
host uses — `AI.make({ fetch })` → `anthropicCompatible({...}).model()` →
`client.stream(input)` — never `client.request` and never POSTing hook-level
JSON directly. It exists so the wire-level variant contract can be verified
before any money is spent, and it is the only sanctioned way to run the Gate 2
sequences.

### Runtime install (one-time)

The replay imports the real `@opencode/ai` `.js` files, so it needs an installed
copy (Gate 1 only unpacked readable source). Install it with dependencies and
`--ignore-scripts`, e.g. from this repo root:

```bash
mkdir -p .omagents/cache-experiments/ai-runtime
cd .omagents/cache-experiments/ai-runtime
npm install --ignore-scripts --no-save @opencode/ai@2.4.5
```

This leaves `node_modules/@opencode/ai` plus npm's hidden
`node_modules/.package-lock.json`. `--wire-check` calls `verifyAiRuntime()`,
which fails (exit `1`) unless `node_modules/@opencode/ai/package.json` reports
version `2.4.5` **and** `node_modules/.package-lock.json` records the tarball
integrity `sha512-RgG3uVyOAbq2d3wzWb4zULydn6fke7iVuuAQyf+GdtnWFMItuwvXGYnhI5PDvH7xKQtrZyYPVPLY+ESnX78a5g==`.
The same check runs `opencode --version` locally (10-second bound) and requires
that host semver to equal the `@opencode/ai` package version, so the replay is
always the installed host's own adapter; the result records `hostVersion` and
`hostVersionMatches`. It is memoized per process, so repeated `replayVariant`
calls (and every `--wire-check` send) verify once. `replayVariant` also verifies
before sending, so importing and calling it directly (Task 4) is checked too.
`.omagents/` is gitignored; nothing here is committed or added to any
`package.json`. `OMAGENTS_AI_RUNTIME_DIR` may override the default install path.

### Modes

```bash
node scripts/cache-probe/replay.mjs --dry-run     # pure; no host process, no HTTP
node scripts/cache-probe/replay.mjs --wire-check  # local loopback; no external network
```

`--dry-run` and the loopback capture server are exercised in CI by
`tests/cache-probe-replay.test.js` (pure/deterministic). `--wire-check` needs the
one-time `@opencode/ai@2.4.5` install and real host tie, so it is not executed in
CI; its conclusions below are recorded from a manual run, not a CI gate. The
host-tie unit test is opt-in for the same reason: run
`OMAGENTS_CACHE_PROBE_VERIFY_RUNTIME=1 node --test tests/cache-probe-replay.test.js`
after installing the runtime, so the default `npm test` never depends on the
local `opencode` version or on repo-local `.omagents/` state.

**`--dry-run`** (exit `0` on success) asserts, from pure data structures: the
declared request counts; the first request of each sequence is the single
`warmup` (excluded from measured totals); every later request is a cumulative
extension (with distinct appended content for `no-board` and `tool-append`); the
fixed-width run ID sits at the start of the first stable text part, before the
bootstrap; Variant A places the Board at the front, Variant B at the tail with no
hint, Variant C at the tail with a manual hint on the stable part immediately
before the Board (and never on the Board); per-variant normalization is identical
across A/B/C for **every** request (not just the last); and the pairing helper
links a candidate run to a same-sequence arm-`A` baseline. It also reports the
`chars/4` stable-prefix estimate and never claims the run-ID slot is
token-equivalent.

**`--wire-check`** (exit `0` on success) starts the local loopback and replays
`board-update` and `tool-append` for all three variants through the real AI
client, then asserts on the captured Anthropic wire bodies: the Board is the
first block for A and the last block for B/C; B's stable block before the Board
carries no `cache_control`; C's stable block carries `cache_control` while
C's Board block does not. It also pins the four-breakpoint claim the manual hint
relies on: B has no manual hint, so `auto` spends its fourth breakpoint on the
conversation tail (the Board itself), while C's manual hint consumes that slot
and its Board stays unhinted. Normalized structures are identical across A/B/C
after run-ID → placeholder and Board/cache-field removal.

The wire check also asserts that every measured request's normalized usage has
numeric `inputTokens` and `outputTokens` (the loopback returns `0` input /
`2` output; `0` is valid), returns a per-POST raw request SHA-256 alongside every
wire body, and asserts every captured request hostname is loopback. The loopback
is closed and no outbound traffic leaves `127.0.0.1`.

Variant C is fail-closed against Gate 1: the real replay path calls
`assertGate1Passed()`, which requires the Gate 1 artifact at
`.omagents/cache-experiments/gate1/gate1-result.json` with `ok: true`,
`stripped: false`, `hinted.cacheControlFound: true`,
`control.cacheControlFound: false`, and a matching `aiPackage.version`. Run Gate
1 first; `--wire-check` and any Variant C replay need that artifact.

The usage parser (`parseAnthropicStreamUsage`) merges every SSE `data:` frame as
`message.usage ?? usage`, right-biased so `message_delta` overrides
`message_start` while preserving native Anthropic field names
(`input_tokens`, `output_tokens`, `cache_read_input_tokens`,
`cache_creation_input_tokens`, ...). The captured body is read from a
synchronously-created clone whose promise is awaited only after the stream loop,
so TTFT reflects real streaming rather than full-body buffering.

### Budget guard

`replayVariant` refuses before sending unless `budget.authorized === true` and
`budget.maxRequests >= requests.length`. It fails closed: unless
`budget.allowRemote === true`, the `baseURL` must be parseable and its hostname
must be loopback. A missing, relative, or unparseable `baseURL` is refused rather
than falling through to a provider default, and the capture wrapper independently
rejects any outbound request whose URL hostname is not loopback. `--wire-check`
never sets `allowRemote`, so a real provider run is impossible from this harness
unless an explicit authorized budget opts in.

### Stable-prefix minimum (Task 4)

The default synthetic stable payload is small. `buildSequences({ runId,
stablePadTokens })` deterministically appends identical padding (after the
run-ID/bootstrap) to grow it, and `replayVariant({ ..., minimumStableTokens })`
throws when the estimate is below the requested minimum. The estimate is a
documented `ceil(chars / 4)` approximation, **not** a tokenizer, and is recorded
in the summary/return value with the padding amount. Task 4 must pass the
selected model's documented cacheable minimum and prove token equivalence with a
tokenizer or a calibration request; it must never treat the estimate as proof.
`--dry-run` and `--wire-check` keep the default (no padding).

### Token equivalence (recorded, not claimed)

Run records carry `tokenEquivalence: { verified, method, calibration }`,
defaulting to `{ verified: false, method: null, calibration: null }`. A record may
set `verified: true` only with a non-empty `method` or a calibration result with
`equalInputTokens: true`; `makeRunRecord` refuses an unsubstantiated claim. Fixed
width over a fixed alphabet is **not** evidence that an 8-char ID tokenizes
identically across arms — establishing that is Task 4's separate calibration
step and is never asserted here.

### Pairing helper (Task 4)

`makeRunRecord` builds the documented run-record shape
(`{ arm, sequence, id, measured, wholeRunCost, pairsWith, cacheReadTokens,
tokenEquivalence }`), and `pairRuns(candidate, baseline)` sets `pairsWith` to a
same-sequence arm-`A` baseline's id. It rejects a non-`A` baseline, a sequence
mismatch, and — by default — any unverified `tokenEquivalence` on either record.
Pairing unverified runs is possible only with the explicit
`{ allowUnverifiedPair: true }` simulation switch; such a pair is never treated
as verified. Task 4 must perform the calibration request before pairing B/C
against A.
