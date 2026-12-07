# Cache probe

Disposable, test-only tooling for the OpenCode V2 prompt-cache experiment. It
measures, with a negative control, whether a part-level
`cache: { type: "ephemeral" }` hint on a plugin-injected **user message content
part** (the position Variant C uses) actually reaches the provider wire request
as `cache_control` — and proves the `cache_control` is attributable to the
manual hint rather than the provider's automatic `auto` policy. The four files
here are **not** product code and must not be shipped, installed, or referenced
by any package manifest.

Gate 1 is **field-transport and attribution evidence only**: it shows the manual
`cache` hint is preserved on the outgoing wire request and is not explained by
the `auto` policy. It is **not** evidence of a cache hit, of any provider
caching behaviour, or of a mergeable optimization.

## Files

| File | Role |
|------|------|
| `analyze.mjs` | Pure analyzer (Task 1). Exports `classifyHint`, `normalizeUsage`, `runTotals`, `summarizeArms`, `evaluateGate`. No I/O, no network. |
| `loopback.mjs` | Local Anthropic-Messages-compatible capture server (`startLoopback`). Records sanitized requests before responding with the minimal SSE stream the installed adapter needs to finish. |
| `probe-plugin.js` | Disposable OpenCode V2 plugin (`{ id: "omagents-cache-probe", setup(ctx) }`) that appends a stable marked part plus a tail part to the last user message via `ctx.session.hook("context")`. |
| `gate1.mjs` | Gate 1 orchestrator. Runs **hinted** and **control** modes in isolated trees, then `classifyHint` over each capture set. |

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

No real model is called and no outbound traffic leaves `127.0.0.1`. The child
process tree is killed on timeout or completion; the loopback port is
ephemeral and released on close.

Sanitized captures (`{ method, path, headers, body }`) are written to
`.omagents/cache-experiments/gate1/{hint,control}/captures/request-<n>.json`
before responses; `authorization`, `x-api-key`, `api-key`, and cookie headers
are replaced with `"[redacted]"`.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | Attributable: hinted `markedTextFound && cacheControlFound` AND control `markedTextFound && !cacheControlFound` (with the stable block not last). |
| `2` | Hint stripped/ignored: hinted lacks `cache_control`, or the control also shows one, or the marked text is missing/misplaced. |
| `1` | Harness failure (either mode did not complete against the loopback, no capture, or an internal error). |

The JSON summary (also written to `gate1-result.json`) reports, per mode, the
host and AI package versions, capture path, request count, the
`markedTextFound`/`cacheControlFound` classification, the marked block's
`location` (role, message index, content index, total blocks, `isLastBlock`),
and the stable and tail block JSON.

## Gate 1 result

Both modes completed against the loopback (exit code `0`):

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