# Pi Subagent Transcript Visibility Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans (or subagent-driven-development) and track steps with `- [ ]`.

**Goal:** Make each Pi background child's normalized input/activity/output available to the parent model (`subagent_log`, failure digest, `parallel_status`, `wait_for_jobs`) and to the human in Pi TUI (live non-modal widget, pinned view, history overlay), backed by a bounded transcript artifact.

**Architecture:** Pi adapter (`packages/pi/src/transcript.js`, `viewer.js`) normalizes the child's existing JSONL/stderr stream into a bounded in-memory transcript and finalizes a derived artifact during Board settlement. Reads flow through one authorized layer. Core gains a narrow tool-policy entry, exact-size `writeArtifact` reservation, terminal legacy-projection refresh, and a trusted `artifact.abandon` RPC. No JobDto/Board schema change.

**Tech Stack:** Node ESM, node:test, Pi extension API (`@earendil-works/pi-coding-agent` types/docs), Core Job Board/ArtifactStore, DSH TypeScript untouched.

**Spec:** `docs/specs/2026-12-25-pi-subagent-transcript-design.md`

## Global Constraints

- No `JobDto`, durable Board schema, or artifact store schema changes.
- No changes to `--no-session` child invocation, environment, timeout, cancellation, reaping, or notification/acknowledgement contracts.
- No commit/push/tag/publish without explicit owner authorization.
- All authored code, comments, tests, and docs in English; keep platform path rules (`platformPath`, no direct `node:path` in authored package code beyond existing legacy imports; new modules must use Core `platformPath` if they touch paths).
- `packages/pi/src/contract.js` and `PI_CONTRACT_VERSION` unchanged.
- Startup silence: no `console.error` / stderr output; diagnostics only via existing channel.
- Prompt-cache invariants: Board note stays request-tail; no message-history/system-prompt append beyond existing idempotent policy marker.
- Keep `packages/pi/src/board.js:settle` cyclomatic complexity ≤ 9 (extract helpers).
- Bounded transcript: document ≤ 512 KiB including meta header; per-job pin/ring limits as spec; display sanitation (ANSI strip + credential redaction, preserve paths).

## Review Focus

- Failed/cancelled/timeout/early-terminal jobs still expose a bounded failure digest and `subagent_log` trace (not just error code).
- Unknown/out-of-scope job ids are indistinguishable from not-found across `subagent_log` and `/ps`.
- Settlement concurrency: `dispose()` and `cancel()` during settlement never rewrite or re-cancel a settled job; terminal `pending` fires once.
- Widget lifecycle: no startup call with no jobs, no stderr, no editor replacement, 250 ms tick only while active, clears on session switch/shutdown.
- `resultBinding` (research) jobs never conflict with research ingestion and keep their existing result artifacts.

---

### Task 1: Core artifact/quota/abandonment + markTerminal projection

**Files:**

- Modify: `packages/core/src/artifacts.js` (`reserve`, `writeArtifact`, add `artifactIdFor` already exists)
- Modify: `packages/core/src/job-board/job-board.js` (`markTerminal`)
- Modify: `packages/core/src/board-service/runtime.js`, `packages/core/src/board-service/client.js`
- Test: `packages/core/test/artifacts.test.js` (or existing artifact tests), `packages/core/test/job-result.test.js`/job-board tests, `packages/core/test/board-service.test.js`

**Interfaces:**

- `writeArtifact` reserves `payload.length` instead of `maxBlobBytes` for new and retry-open paths; `importArtifact`/stream writers unchanged.
- `markTerminal` updates `projectLegacyResult(job.result, { executionState: job.executionState, ...(resultSummary ? {resultSummary} : {}) })` whenever `job.result` exists.
- Board Service method `artifact.abandon` params `{ invocation, owner, importKey, reason }`: authorize owner like `artifact.write`, derive `artifactId = artifacts.artifactIdFor(owner, importKey)`, verify not referenced by `resultArtifacts(job)`, create abandonment grant with `createArtifactAbandonmentGrant`, call `abandonArtifact(artifactId, { grant, confirmAbandonment: true })` inside mutation queue (`isMutatingMethod` includes it). Client `artifacts.abandonArtifact(owner, importKey, { reason })`.

- [ ] Write failing Core tests for exact-size quota, retry path, abandon authorization/refusal/TOCTOU serialization, markTerminal failed legacyProjection executionState.
- [ ] Implement and run Core tests.

### Task 2: Tool-policy `transcript` base tool

**Files:**

- Modify: `packages/core/src/hosts/host-manifest.js`: add `transcript` to `BASE_TOOL_IDS`; `SHARED_TOOL_LINES`, `TOOL_NAME_KEYS` (`subagent_log`); Pi policy `tools.transcript`, `NAMING.pi.subagent_log`, `OWN_TOOLS.pi` add `transcript`; add `policy.unsupported.transcript` to opencode-v1/v2, codex, dsh.
- Modify: `packages/core/src/hosts/tool-policy.js`: `TOOL_OPERATIONS.transcript = null`.
- Modify: `packages/core/test/fixtures/reference-host/manifest.js` (unsupported transcript), `packages/core/test/fixtures/host-policy-manifest-baseline.json` (regenerate/update), `packages/core/test/tool-policy.test.js` liveTools include `subagent_log`.
- Test: tool-policy tests, host-manifest tests, governance snapshot tests.

- [ ] Update manifest/policy + fixtures/tests; verify Core tests.

### Task 3: Pi transcript module

**Files:**

- Create: `packages/pi/src/transcript.js`
- Test: `packages/pi/test/transcript.test.js`

**Interfaces:**

- `createTranscriptHandle({ jobId, description, model, thinking, cwd, prompt, now })` → handle with `record(record)`, `recordStderr(chunk)`, `endStderr()`, `freeze()`, `snapshot()`, `entries()`, `activity()`, `revision`, `subscribe(listener)` (or shared hub), `setTerminalError(error)`, digest builder.
- `sanitizeTranscriptText(text)` / formatters; `formatFailureDigest(handle|entries, error)`; `encodeTranscriptDocument(snapshot)`; `parseTranscriptDocument(buffer)`; `sliceTranscript(snapshot, { tail, beforeSeq, kinds })`.
- Bounds/caps/pinned meta+user/sha dedupe/streaming `message_update` `contentIndex` map/ignored events per spec.

- [ ] Write unit tests covering normalization, ignored events, streaming toolcall correlation, prompt sha dedupe, pinning/eviction, ≤512KiB doc, activity, sanitation/redaction, digest, NDJSON slice/filter.
- [ ] Implement module; run tests.

### Task 4: Pi capture pipeline + artifact settlement

**Files:**

- Modify: `packages/pi/src/runner.js`: internal `onRecord` for all stdout records + raw stderr chunk collector; synchronous `freeze()` before `onExit`; no transcript artifact writer.
- Modify: `packages/pi/src/board.js`: create handles in `launch()` and `launchKeyed()`; settlement marker/`handles.delete`; `cancel()` settling guard; result ownership for `resultBinding`; atomic `writeArtifact` bounded 2000 ms + abandon cleanup; recordResult before markTerminal; snapshotText failure digest; activity hub; local digest cache; exposure helpers for tools (`readTranscript`, `transcriptMeta`, `activityFor`, `subscribeActivity`, digest); dispose clears.
- Modify: `packages/pi/src/diagnostics.js`: capability prefix/remediation `transcript`; `ERR_PI_TRANSCRIPT_CAPTURE`, `ERR_PI_TRANSCRIPT_ARTIFACT`.
- Test: `packages/pi/test/runner.test.js`, `packages/pi/test/board.test.js`, `packages/pi/test/research.test.js`, `packages/pi/test/diagnostics.test.js`.

- [ ] Write/adjust failing tests (runner capture/freeze, settlement order/single pending, research completed no conflict, cancel during settlement, dispose settling, artifact failure/abandon, exact artifacts count 3, isolated memory).
- [ ] Implement; run Pi suite.

### Task 5: Pi model-facing tools and wait enrichment

**Files:**

- Modify: `packages/pi/src/tools.js`: register `subagent_log` (params/behavior per spec), top-level `transcripts` map on `parallel_status`, wait injection of activity/digest provider.
- Modify: `packages/pi/src/wait.js`: activity subscription/coalescing; same-line activity partial within 10 lines; settled aggregate failure digest budgets; details activity/failureDigest.
- Test: `packages/pi/test/extension.test.js`, `packages/pi/test/wait.test.js`, `packages/pi/test/tools` (if any).

- [ ] Write failing tests for `subagent_log`, authorization/not-found, live vs artifact read, pagination/filter, parallel_status top-level map + strict tasks DTO, wait activity/digest budgets.
- [ ] Implement; run tests.

### Task 6: Pi TUI widget, `/ps` forms, viewer

**Files:**

- Create: `packages/pi/src/viewer.js` (width/ANSI/CJK wrapping, widget component factory, overlay history component, plain-text fallback; no host imports).
- Modify: `packages/pi/src/extension.js`: `/ps` argument parsing (`/ps`, `/ps <jobRef>`, `/ps history <jobRef>`, usage), widget mount/lifecycle/pin/retained terminal summaries/250ms tick only active, overlay open/close cleanup, session switch/shutdown cleanup, TUI guards.
- Test: `packages/pi/test/extension.test.js`, `packages/pi/test/contract.test.js` (policy snapshot updates), `packages/pi/test/package-surface.test.js` (no new host imports), new `packages/pi/test/viewer.test.js`.

- [ ] Write failing tests (fake Pi API widget/custom/notify, lifecycle, no stderr, no context/message mutation, viewer wrapping).
- [ ] Implement; run tests.

### Task 7: Docs and full gates

**Files:**

- Modify: `AGENTS.md` Pi/tool-policy/test sections; `packages/pi/AGENTS.md`; `README.md` + 4 translations; `packages/pi/README.md`; spec status; update hardcoded tool lists in `scripts/test-packed-installs.js` if needed.
- Run: `npm test --workspace @omagents/omagents-pi`, Core suite, root tests (`tests/*.test.js`, `scripts/*.test.js` relevant), `npm run format:check` (or format), `node scripts/run-tests-per-file.js`? Use package scripts; `npm test` if feasible; `npm run pack:all`/`test:packed` if time permits. Do not commit.

- [ ] Update docs/READMEs and hardcoded lists.
- [ ] Run format, unit suites, governance/documentation tests.
