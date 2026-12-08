# OpenCode V2 Cache Probe and Experiment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Determine with real host-path evidence whether an OpenCode V2 Board-placement or manual-cache-hint change improves provider cache usage, cost, and TTFT enough to justify a separate product change.

**Architecture:** Build a disposable, test-only probe harness under `scripts/cache-probe/`. Gate 1 proves whether the installed host preserves and translates a part-level cache hint. Gate 2 replays deterministic sequences through the exact `@opencode/ai` request path and measures native provider usage. Pure aggregation and gate logic is unit-tested; live provider runs are manually authorized and never run in CI.

**Tech Stack:** Node.js ESM, `node:test`, local HTTP loopback, installed OpenCode 2.4.x and its bundled `@opencode/ai`, one explicitly authorized provider/model.

**Spec:** `docs/specs/2026-12-07-prompt-cache-optimization-design.md`

## Global Constraints

- This plan does not authorize provider spending. Every live call requires explicit user approval and a stated budget.
- No product code, dependency, skill, MCP, or published-package change.
- Use synthetic prompts only. Never read real sessions, repository content, credentials, or user prompts.
- Never print authorization headers; redact them before writing captures.
- Write raw captures only beneath ignored `.omagents/cache-experiments/`.
- Missing usage fields are reported as missing, never converted to zero.
- Never assume a cache hit from equal prefixes or emitted markers.
- Every measured variant must pass through the installed `@opencode/ai` translation; never POST hook-level JSON directly.
- C is V2-only. Do not infer V1 behavior.
- Git commits require explicit user authorization.

## Review Focus

- A hint that is silently stripped by the session hook must stop the manual-hint branch instead of being reported as working.
- A provider that omits cache-usage fields must not be scored as a zero-valued hit.
- A unique run ID must sit before every candidate breakpoint, and token-equivalence must be checked rather than assumed from string width.
- Aggregation must be per complete run, not pooled per request, so one long step cannot dominate the gate.
- Cache-write cost and warm-up cost must be able to defeat an apparent uncached-token improvement.

---

### Task 1: Pure usage normalization and gate evaluation

**Files:**

- Create: `scripts/cache-probe/analyze.mjs`
- Create: `tests/cache-probe.test.js`

**Interfaces:**

- Produces:
  - `export function normalizeUsage(body, protocol)` → `{ inputTokens?, outputTokens?, cacheReadTokens?, cacheWriteTokens?, uncachedInputTokens?, totalTokens? }`
  - `export function classifyHint(wireBody, marker)` → `{ markedTextFound: boolean, cacheControlFound: boolean, cacheControlPositions: number[] }`
  - `export function runTotals(requests, prices)` → `{ uncachedInputTokens, cost, medianTtftMs, complete }`
  - `export function summarizeArms(runs)` → per arm/sequence `{ medianUncached, medianCost, medianTtft, medianWholeRunCost }`, where each run record carries `{ arm, sequence, id, measured: runTotals(...), wholeRunCost, pairsWith }`
  - `export function evaluateGate(summary)` → `{ passed: boolean, failures: string[] }`

- [ ] **Step 1: Write failing tests for normalization and gate logic**

Create `tests/cache-probe.test.js`:

```js
import assert from "node:assert/strict"
import { test } from "node:test"

import {
  classifyHint,
  evaluateGate,
  normalizeUsage,
  runTotals,
  summarizeArms,
} from "../scripts/cache-probe/analyze.mjs"
```

Cover:

- Anthropic usage `{ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }` normalizes with `uncachedInputTokens === input_tokens`.
- OpenAI usage `{ prompt_tokens, completion_tokens, prompt_tokens_details: { cached_tokens } }` yields `cacheReadTokens === cached_tokens` and `uncachedInputTokens === prompt_tokens - cached_tokens`.
- DeepSeek `{ prompt_cache_hit_tokens, prompt_cache_miss_tokens }` preserves both and never invents `cacheWriteTokens`.
- A body with no usage returns all fields `undefined`.
- `classifyHint` finds `cache_control` only when it is attached to the marked text block, not elsewhere.
- `runTotals` excludes `warmup: true` requests and sums the rest.
- `summarizeArms` computes medians over per-run totals, not over individual requests.
- `evaluateGate` fails when cache reads are absent, when uncached input improves by exactly 19%, when cost improves by exactly 9%, when fewer than four of five pairs improve, and when TTFT regresses by more than 10%.
- `evaluateGate` passes a fixture that meets every threshold.

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test tests/cache-probe.test.js`

Expected: FAIL with `Cannot find module .../scripts/cache-probe/analyze.mjs`.

- [ ] **Step 3: Implement the pure analyzer**

Implement in `scripts/cache-probe/analyze.mjs`:

- usage extraction by protocol with explicit optional fields;
- cost using a caller-supplied price table `{ input, cacheRead, cacheWrite, output }` per million tokens;
- per-run aggregation that sums uncached input and cost over measured requests only;
- TTFT median within a run, then the median of those per-run medians;
- gate checks matching the thresholds below.

Gate thresholds, fixed:

1. Native cache-read evidence exists for the intended stable prefix.
2. Median per-run uncached-input total falls at least 20% versus Variant A for each primary sequence, and at least four of five paired runs improve.
3. Median per-run measured cost falls at least 10% after cache-write charges, and median whole-run cost including warm-ups does not increase.
4. Median of per-run TTFT medians regresses by no more than 10%.
5. The no-Board control changes cost by no more than +5% and TTFT by no more than +10%.

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test tests/cache-probe.test.js`

Expected: PASS.

- [ ] **Step 5: Commit (only with explicit user authorization)**

```bash
git add scripts/cache-probe/analyze.mjs tests/cache-probe.test.js
git commit -m "test(cache): add pure usage normalization and gate evaluation"
```

---

### Task 2: Gate 1 host-path and wire probe

**Files:**

- Create: `scripts/cache-probe/loopback.mjs`
- Create: `scripts/cache-probe/probe-plugin.js`
- Create: `scripts/cache-probe/gate1.mjs`
- Create: `scripts/cache-probe/README.md`

**Interfaces:**

- Produces:
  - `export async function startLoopback({ captureDir, host = "127.0.0.1", port = 0 })` → `{ url, requests, close() }`
  - `gate1.mjs` exits `0` with a JSON summary on success, `2` when the host path strips the hint, `1` on harness failure.
- `probe-plugin.js` is a disposable OpenCode V2 plugin: `{ id: "omagents-cache-probe", setup(ctx) }`.

- [ ] **Step 1: Record the installed host facts**

Run and save outputs under `.omagents/cache-experiments/gate1/`:

```bash
opencode --version
npm root -g
find <opencode-install-dir> -path "*@opencode*ai*" -name package.json -maxdepth 6
```

Record the exact host and AI package versions in `scripts/cache-probe/README.md`. Locate the installed Anthropic-compatible adapter source that performs request translation.

- [ ] **Step 2: Implement the loopback capture server**

`startLoopback` must:

- accept `POST /v1/messages` and any configured base path;
- capture `{ method, path, headers, body }` with authorization and API-key headers replaced by `"[redacted]"`;
- write each capture to `captureDir/request-<n>.json` before responding;
- return the minimal streaming response the installed adapter requires;
- expose request count and a repeat-safe `close()`.

Do not guess the stream shape: read the installed adapter and reproduce only the events it requires to finish successfully.

- [ ] **Step 3: Implement the disposable probe plugin**

`probe-plugin.js` registers V2 `context` and adds one uniquely marked text part with a cache hint:

```js
const MARKER = "OMAGENTS_CACHE_PROBE_7f3c"
const part = { type: "text", text: `${MARKER} stable probe payload`, cache: { type: "ephemeral" } }
```

It must insert the part once per event and be idempotent on replay. Record whether the host rejects the field at registration time or silently drops it.

- [ ] **Step 4: Implement the Gate 1 orchestrator**

`gate1.mjs` must:

1. create an isolated `HOME` and `XDG_CONFIG_HOME` under `.omagents/cache-experiments/gate1/home/`;
2. write an `opencode.json` pointing one provider at the loopback URL;
3. install the probe plugin through the isolated config only;
4. run `opencode run "synthetic cache probe"` with a bounded timeout;
5. stop the loopback;
6. read the captured wire body and run `classifyHint`;
7. print and write `gate1-result.json` with the installed versions, capture path, and classification.

- [ ] **Step 5: Verify Gate 1 locally without a model**

Run: `node scripts/cache-probe/gate1.mjs`

Expected:

- the host starts and completes against the loopback;
- the captured body contains the marked text;
- `gate1-result.json` reports `markedTextFound: true` and either `cacheControlFound: true` or `false`.

If the host cannot complete against the loopback, fix the loopback against the installed adapter. Do not substitute a direct `@opencode/ai` call for the host path.

- [ ] **Step 6: Apply the Gate 1 decision**

- `cacheControlFound: true` → manual-hint Variant C may proceed to Task 3.
- `cacheControlFound: false` → stop the manual-hint branch. Record the result and do not add provider-specific Core code or patch OpenCode.
- Either way, Variants A and B remain measurable because they use host `auto` behavior.

- [ ] **Step 7: Commit (only with explicit user authorization)**

```bash
git add scripts/cache-probe/loopback.mjs scripts/cache-probe/probe-plugin.js scripts/cache-probe/gate1.mjs scripts/cache-probe/README.md
git commit -m "test(cache): add installed-host cache hint probe"
```

---

### Task 3: Deterministic variant sequences through the exact AI path

**Files:**

- Create: `scripts/cache-probe/replay.mjs`
- Modify: `scripts/cache-probe/README.md`

**Interfaces:**

- Produces:
  - `export function buildSequences({ runId })` → `Record<"no-board" | "board-update" | "board-remove" | "tool-append" | "fresh-turn", SyntheticRequest[]>`
  - `export async function replayVariant({ variant, sequence, provider, model, budget })` → `{ requests, wireBodies }`
- Each request carries a `runId` slot at the start of the first stable text part.

- [ ] **Step 1: Define the fixed sequences**

Implement the five sequences from the spec:

1. `no-board`: three stable multi-step requests with no Board.
2. `board-update`: the stable prefix is fixed while a pending outcome appears and changes.
3. `board-remove`: the next request drops the pending outcome.
4. `tool-append`: assistant/tool messages append after the prior request.
5. `fresh-turn`: a new user message follows prior history.

Each run uses a unique fixed-width token-safe ID. The ID slot goes at the beginning of the first stable text part, before the bootstrap and every candidate breakpoint. Verify with the provider tokenizer, when available, that compared arms have equal stable-prefix token counts and differ only in that slot; otherwise require a calibration request with equal input-token counts. Invalidate the pair if neither check is possible.

- [ ] **Step 2: Implement variants A, B, and C**

- Variant A: standalone Board at the front, host `auto`, no plugin hint.
- Variant B: standalone Board after the stable parts, host `auto`, no plugin hint.
- Variant C: Variant B plus one manual hint on the last stable text part immediately before the Board, only if Gate 1 passed.

Every request must traverse the installed `@opencode/ai` call path used by the host. Capture the final provider wire bodies separately per variant and record their marker positions. Never POST hook-level JSON.

- [ ] **Step 3: Enforce the fixed controls**

Pin provider, model, route, tool definitions and order, stable payload, Board rows, message boundaries, request count, temperature/max tokens, and output controls. Record the raw request hashes and a normalized structural diff that replaces the run-ID slot with a placeholder and permits only the intended Board and cache-field changes.

- [ ] **Step 4: Verify the harness without spending**

Run a dry run that builds all sequences and asserts:

- each sequence has the expected request count;
- every run ID is in the declared slot;
- no warm-up is counted as measured;
- each variant's normalized diff differs from A only in the intended Board placement or cache field.

Run: `node scripts/cache-probe/replay.mjs --dry-run` (exit `0`, no network).

- [ ] **Step 5: Commit (only with explicit user authorization)**

```bash
git add scripts/cache-probe/replay.mjs scripts/cache-probe/README.md
git commit -m "test(cache): add deterministic V2 cache experiment sequences"
```

---

### Task 4: Run the authorized experiment and decide

**Files:**

- Create: `.omagents/cache-experiments/<run-id>/report.md` (ignored, not committed)
- Modify: `scripts/cache-probe/README.md` with the recorded pricing source/date

**Interfaces:**

- Consumes: `replayVariant`, `summarizeArms`, `evaluateGate`.
- Produces: a report with raw per-request records and a gate verdict.

- [ ] **Step 1: Obtain explicit authorization and state the budget**

Record the authorized provider, model, maximum request count, and pricing source/date in the report. If authorization is absent, stop; do not make a provider call.

- [ ] **Step 2: Run interleaved paired samples**

For the primary `board-update` and `tool-append` sequences, run at least five paired fresh runs per arm, interleaved rather than warming one arm sequentially. Label warm-ups separately. If noisy, collect exactly one additional five-pair confirmation batch within the authorized budget; never keep sampling until a desired result appears.

- [ ] **Step 3: Record every measured request**

Record provider, model, route/protocol, host/AI versions, variant, sequence, run, attempt, total input/output tokens, cache-read/write tokens with native field names, uncached input, TTFT, total latency, cache-write count/TTL where exposed, estimated cost with the price source, and request hashes.

- [ ] **Step 4: Aggregate per complete run and evaluate**

Run `summarizeArms` and `evaluateGate` on per-run totals. Report each failure explicitly. A missing usage field is `missing`, not `0`.

- [ ] **Step 5: Apply the decision**

- **Pass:** present the measurements and a minimal diff for approval before any merge. A passing tail-only result does not justify a manual hint; a hint that passes on one provider does not justify Core provider-specific behavior.
- **Fail or unproven:** discard the experimental product patch. Do not introduce a persistent Board snapshot, provider-specific Core fields, or an OpenCode patch. Tasks 1-3 remain test-only artifacts.

- [ ] **Step 6: Stop**

Do not modify product code in this plan. Any product candidate requires a new plan and explicit approval.

---

## Rollback

Delete the `scripts/cache-probe/` directory, `tests/cache-probe.test.js`, and the ignored `.omagents/cache-experiments/` output. No product code, dependency, published package, or user file is involved.
