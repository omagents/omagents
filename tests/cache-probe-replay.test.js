import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { startLoopback } from "../scripts/cache-probe/loopback.mjs"
import {
  BOARD_SENTINEL,
  DECLARED_REQUEST_COUNTS,
  SEQUENCE_NAMES,
  VARIANTS,
  assertBudgetAllowed,
  assertGate1Passed,
  assertStablePrefixMinimum,
  buildSequences,
  estimateStablePrefixTokens,
  isTokenEquivalenceVerified,
  makeRunId,
  makeRunRecord,
  normalizeStructure,
  pairRuns,
  parseAnthropicStreamUsage,
  renderVariant,
  runDryRun,
  verifyAiRuntime,
} from "../scripts/cache-probe/replay.mjs"

const RUN_ID = makeRunId("replay-test")

function boardOf(content) {
  return content[content.length - 1]
}

// --- import is side-effect free ---------------------------------------------

test("importing replay.mjs does not run the CLI or exit the process", () => {
  const moduleUrl = new URL("../scripts/cache-probe/replay.mjs", import.meta.url)
  const script = `const m = await import(${JSON.stringify(moduleUrl.href)}); if (typeof m.makeRunId !== "function") process.exit(3)`
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(result.stdout.trim(), "")
  assert.ok(!/usage: node scripts\/cache-probe\/replay\.mjs/.test(result.stderr))
})

test("pure helpers are importable and deterministic", () => {
  assert.match(makeRunId("x", "y"), /^[A-Z0-9]{8}$/)
  assert.equal(makeRunId("x", "y"), makeRunId("x", "y"))
})

// --- buildSequences ---------------------------------------------------------

test("buildSequences: declared counts, run-ID slot, warm-up marking", () => {
  const built = buildSequences({ runId: RUN_ID })
  assert.deepEqual(Object.keys(built).sort(), [...SEQUENCE_NAMES].sort())

  for (const name of SEQUENCE_NAMES) {
    const sequence = built[name]
    assert.equal(sequence.length, DECLARED_REQUEST_COUNTS[name], `${name} request count`)
    assert.equal(sequence[0].warmup, true, `${name} first request is warm-up`)
    for (let i = 1; i < sequence.length; i++) {
      assert.notEqual(sequence[i].warmup, true, `${name}[${i}] is measured`)
    }
    for (const request of sequence) {
      const firstText = request.messages[0].content[0]
      assert.equal(firstText.type, "text")
      assert.ok(
        firstText.text.startsWith(`${RUN_ID} `),
        `${name}: run ID must sit at the start of the first stable text part`
      )
    }
  }
})

test("buildSequences: every later request is a cumulative extension", () => {
  const built = buildSequences({ runId: RUN_ID })
  for (const name of SEQUENCE_NAMES) {
    const sequence = built[name]
    for (let i = 1; i < sequence.length; i++) {
      const previous = sequence[i - 1].messages
      const current = sequence[i].messages
      assert.ok(current.length >= previous.length, `${name}[${i}] extends`)
      for (let j = 0; j < previous.length; j++) {
        assert.deepEqual(current[j], previous[j], `${name}[${i}] message ${j} is preserved`)
      }
      if (name === "no-board" || name === "tool-append") {
        assert.ok(current.length > previous.length, `${name}[${i}] appends distinct content`)
      }
    }
  }

  // The repeated tool-append continuation must not be byte-identical.
  const append = built["tool-append"]
  const secondContinuation = append[1].messages[append[1].messages.length - 1]
  const thirdContinuation = append[2].messages[append[2].messages.length - 1]
  assert.notDeepEqual(thirdContinuation, secondContinuation)
})

// --- renderVariant ----------------------------------------------------------

test("renderVariant: A front, B tail (no hint), C tail with hint on stable block", () => {
  const request = buildSequences({ runId: RUN_ID })["board-update"][1]
  const a = renderVariant(request, "A")
  const b = renderVariant(request, "B")
  const c = renderVariant(request, "C")

  const contentA = a.messages[a.messages.length - 1].content
  const contentB = b.messages[b.messages.length - 1].content
  const contentC = c.messages[c.messages.length - 1].content

  assert.ok(contentA[0].text.startsWith(BOARD_SENTINEL))
  assert.equal(contentA[0].text, request.board)
  assert.ok(boardOf(contentB).text.startsWith(BOARD_SENTINEL))
  assert.equal(contentB[contentB.length - 1].text, request.board)
  assert.equal(boardOf(contentB).cache, undefined)
  assert.equal(contentB[contentB.length - 2].cache, undefined)

  assert.equal(contentC[contentC.length - 1].text, request.board)
  assert.deepEqual(contentC[contentC.length - 2].cache, { type: "ephemeral" })
  assert.equal(contentC[contentC.length - 1].cache, undefined)
})

test("renderVariant: board-less requests render identically for A/B/C", () => {
  const request = buildSequences({ runId: RUN_ID })["no-board"][2]
  const a = renderVariant(request, "A")
  const b = renderVariant(request, "B")
  const c = renderVariant(request, "C")
  assert.deepEqual(a, b)
  assert.deepEqual(a, c)
})

// --- normalizeStructure -----------------------------------------------------

test("normalizeStructure: replaces run ID, drops Board parts and cache fields", () => {
  const value = {
    model: `probe-${RUN_ID}`,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: `${RUN_ID} hello`, cache: { type: "ephemeral" } },
          { type: "text", text: `${BOARD_SENTINEL} [job alpha] pending: result-a\n` },
        ],
      },
    ],
    cache_control: { type: "ephemeral" },
  }
  const normalized = normalizeStructure(value, RUN_ID)
  assert.equal(normalized.model, "probe-<RUN_ID>")
  assert.equal(normalized.messages[0].content.length, 1)
  assert.equal(normalized.messages[0].content[0].text, "<RUN_ID> hello")
  assert.equal(normalized.messages[0].content[0].cache, undefined)
  assert.equal(normalized.cache_control, undefined)
})

// --- assertBudgetAllowed matrix --------------------------------------------

test("assertBudgetAllowed: unauthorized and over-budget are refused", () => {
  assert.throws(() => assertBudgetAllowed(undefined, 1, "http://127.0.0.1/v1"), /authorized/)
  assert.throws(
    () => assertBudgetAllowed({ authorized: false, maxRequests: 1 }, 1, "http://127.0.0.1/v1"),
    /authorized/
  )
  assert.throws(
    () => assertBudgetAllowed({ authorized: true, maxRequests: 1 }, 2, "http://127.0.0.1/v1"),
    /maxRequests/
  )
})

test("assertBudgetAllowed: missing/unparseable/relative baseURL fail closed", () => {
  const budget = { authorized: true, maxRequests: 3, allowRemote: false }
  assert.throws(() => assertBudgetAllowed(budget, 1, undefined), /missing\/unparseable baseURL/)
  assert.throws(() => assertBudgetAllowed(budget, 1, "/v1"), /missing\/unparseable baseURL/)
  assert.throws(() => assertBudgetAllowed(budget, 1, "not a url"), /missing\/unparseable baseURL/)
})

test("assertBudgetAllowed: loopback ok, remote requires allowRemote", () => {
  const budget = { authorized: true, maxRequests: 3, allowRemote: false }
  assert.doesNotThrow(() => assertBudgetAllowed(budget, 3, "http://127.0.0.1:41234/v1"))
  assert.doesNotThrow(() => assertBudgetAllowed(budget, 3, "http://localhost:41234/v1"))
  assert.doesNotThrow(() => assertBudgetAllowed(budget, 3, "http://[::1]:41234/v1"))

  assert.throws(
    () => assertBudgetAllowed(budget, 3, "https://api.anthropic.com/v1"),
    /requires budget.allowRemote === true/
  )
  assert.doesNotThrow(() =>
    assertBudgetAllowed({ ...budget, allowRemote: true }, 3, "https://api.anthropic.com/v1")
  )
})

// --- parseAnthropicStreamUsage ---------------------------------------------

test("parseAnthropicStreamUsage: merges message_start.message.usage with later message_delta.usage", () => {
  const sse = [
    "event: message_start",
    'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":4,"cache_creation_input_tokens":3,"output_tokens":0}}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
    "",
  ].join("\n")

  assert.deepEqual(parseAnthropicStreamUsage(sse), {
    input_tokens: 12,
    cache_read_input_tokens: 4,
    cache_creation_input_tokens: 3,
    output_tokens: 7,
  })
})

test("parseAnthropicStreamUsage: falls back to top-level usage and keeps native names", () => {
  const sse = 'data: {"type":"message_delta","usage":{"output_tokens":2}}\n\n'
  assert.deepEqual(parseAnthropicStreamUsage(sse), { output_tokens: 2 })
  assert.deepEqual(parseAnthropicStreamUsage("not sse"), {})
})

// --- stable prefix padding + minimum ---------------------------------------

test("buildSequences: stablePadTokens grows the estimated stable prefix", () => {
  const base = buildSequences({ runId: RUN_ID })["board-update"]
  const padded = buildSequences({ runId: RUN_ID, stablePadTokens: 400 })["board-update"]

  const baseEstimate = estimateStablePrefixTokens(base)
  const paddedEstimate = estimateStablePrefixTokens(padded)
  assert.ok(
    paddedEstimate.estimatedTokens > baseEstimate.estimatedTokens,
    `${paddedEstimate.estimatedTokens} should exceed ${baseEstimate.estimatedTokens}`
  )
  assert.equal(padded[0].stablePadTokens, 400)
  assert.equal(padded[0].stablePadChars, 1600)

  // Padding is identical across every request in the sequence.
  const firstTexts = padded.map((request) => request.messages[0].content[0].text)
  for (const text of firstTexts) assert.equal(text, firstTexts[0])

  assert.throws(
    () => assertStablePrefixMinimum(base, baseEstimate.estimatedTokens + 1),
    /below required minimum/
  )
  const accepted = assertStablePrefixMinimum(padded, paddedEstimate.estimatedTokens)
  assert.equal(accepted.estimatedTokens, paddedEstimate.estimatedTokens)
})

// --- makeRunRecord / pairRuns ----------------------------------------------

const VERIFIED = {
  verified: true,
  method: "synthetic-calibration",
  calibration: { equalInputTokens: true, inputTokens: 1000 },
}

function runRecord(arm, sequence, id, tokenEquivalence) {
  return makeRunRecord({
    arm,
    sequence,
    id,
    requests: [
      {
        warmup: false,
        ttftMs: 100,
        usage: {
          uncachedInputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    ],
    prices: { input: 1, cacheRead: 0.25, cacheWrite: 1.25, output: 15 },
    wholeRunCost: 10,
    tokenEquivalence,
  })
}

test("makeRunRecord: token equivalence defaults to unverified", () => {
  const record = runRecord("A", "board-update", "a0")
  assert.deepEqual(record.tokenEquivalence, { verified: false, method: null, calibration: null })
  assert.equal(isTokenEquivalenceVerified(record.tokenEquivalence), false)
})

test("makeRunRecord: verified requires a method or equal-token calibration", () => {
  assert.throws(
    () => runRecord("A", "board-update", "a0", { verified: true }),
    /requires a non-empty method or a calibration result/
  )
  const viaMethod = runRecord("A", "board-update", "a1", { verified: true, method: "calibrated" })
  assert.equal(isTokenEquivalenceVerified(viaMethod.tokenEquivalence), true)
  const viaCalibration = runRecord("A", "board-update", "a2", {
    verified: true,
    calibration: { equalInputTokens: true },
  })
  assert.equal(isTokenEquivalenceVerified(viaCalibration.tokenEquivalence), true)
})

test("pairRuns: pairs verified same-sequence runs and refuses unverified pairs", () => {
  const baseline = runRecord("A", "board-update", "A|board-update|0", VERIFIED)
  const candidate = runRecord("B", "board-update", "B|board-update|0", VERIFIED)
  assert.equal(pairRuns(candidate, baseline).pairsWith, baseline.id)

  const unverified = runRecord("B", "board-update", "B|board-update|1")
  assert.throws(
    () => pairRuns(unverified, baseline),
    /candidate run token equivalence is not verified/
  )

  const unverifiedBaseline = runRecord("A", "board-update", "A|board-update|1")
  assert.throws(
    () => pairRuns(candidate, unverifiedBaseline),
    /baseline run token equivalence is not verified/
  )

  // Explicit simulation is the only way to pair unverified records.
  assert.equal(
    pairRuns(unverified, unverifiedBaseline, { allowUnverifiedPair: true }).pairsWith,
    unverifiedBaseline.id
  )
})

test("pairRuns: rejects a non-A baseline and a sequence mismatch", () => {
  const candidate = runRecord("B", "board-update", "B|board-update|0", VERIFIED)
  const nonA = runRecord("B", "board-update", "B|board-update|1", VERIFIED)
  assert.throws(() => pairRuns(candidate, nonA), /must have arm "A"/)

  const otherSequence = runRecord("A", "tool-append", "A|tool-append|0", VERIFIED)
  assert.throws(() => pairRuns(candidate, otherSequence), /sequence mismatch/)
})

// --- Gate 1 evidence guard --------------------------------------------------

test("assertGate1Passed: accepts matching evidence and fails closed otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "omagents-gate1-"))
  const path = join(dir, "gate1-result.json")
  const runtime = { actualVersion: "2.4.5" }
  const good = {
    ok: true,
    stripped: false,
    aiPackage: { version: "2.4.5" },
    hinted: { cacheControlFound: true },
    control: { cacheControlFound: false },
  }

  try {
    assert.throws(() => assertGate1Passed(join(dir, "missing.json"), runtime), /Gate 1 evidence/)

    writeFileSync(path, JSON.stringify(good))
    assert.doesNotThrow(() => assertGate1Passed(path, runtime))

    writeFileSync(path, JSON.stringify({ ...good, stripped: true }))
    assert.throws(() => assertGate1Passed(path, runtime), /stripped/)

    writeFileSync(path, JSON.stringify({ ...good, hinted: { cacheControlFound: false } }))
    assert.throws(() => assertGate1Passed(path, runtime), /hinted/)

    writeFileSync(path, JSON.stringify({ ...good, aiPackage: { version: "9.9.9" } }))
    assert.throws(() => assertGate1Passed(path, runtime), /aiPackage/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- runtime verification is wired into replay -----------------------------

test("verifyAiRuntime: ties @opencode/ai to the local opencode host", (t) => {
  // Opt-in: this guard reads the host's installed `opencode` binary and a
  // manually installed disposable runtime. The default suite must stay
  // hermetic — a developer machine whose host upgraded past the pinned adapter
  // must not turn `npm test` red, and CI must not depend on a repo-local
  // directory happening to be absent. Set the variable explicitly after the
  // one-time runtime install described in scripts/cache-probe/README.md.
  if (process.env.OMAGENTS_CACHE_PROBE_VERIFY_RUNTIME !== "1") {
    t.skip("set OMAGENTS_CACHE_PROBE_VERIFY_RUNTIME=1 with the disposable runtime installed")
    return
  }
  const runtime = verifyAiRuntime()
  assert.equal(runtime.actualVersion, runtime.hostSemver)
  assert.equal(runtime.hostVersionMatches, true)
})

test("verifyAiRuntime: every fail-closed branch is deterministic and covered", () => {
  // Build a minimal ai-runtime tree: <root>/node_modules/@opencode/ai/package.json
  // plus <root>/.package-lock.json (read via join(dir, "..", "..")).
  const root = mkdtempSync(join(tmpdir(), "ai-runtime-guard-"))
  const runtimeDir = join(root, "node_modules", "@opencode", "ai")
  const pkgPath = join(runtimeDir, "package.json")
  // Mirrors `verifyAiRuntime`: join(aiRuntimeDir, "..", "..", ".package-lock.json").
  const lockPath = join(root, "node_modules", ".package-lock.json")
  try {
    // (1) Missing package.json fails closed before any host probe.
    mkdirSync(runtimeDir, { recursive: true })
    assert.throws(
      () => verifyAiRuntime({ aiRuntimeDir: runtimeDir, hostVersion: "2.4.5" }),
      /not found at/
    )

    // (2) Version mismatch is rejected even if the host matches the package.
    writeFileSync(pkgPath, JSON.stringify({ version: "9.9.9" }))
    assert.throws(
      () =>
        verifyAiRuntime({
          aiRuntimeDir: runtimeDir,
          hostVersion: "9.9.9",
          expectedVersion: "2.4.5",
          expectedIntegrity: "sha512-test",
        }),
      /version mismatch: expected 2\.4\.5, got 9\.9\.9/
    )

    // (3) Integrity mismatch is rejected when the SRI differs from the lockfile.
    writeFileSync(pkgPath, JSON.stringify({ version: "2.4.5" }))
    writeFileSync(
      lockPath,
      JSON.stringify({
        packages: { "node_modules/@opencode/ai": { integrity: "sha512-wrong" } },
      })
    )
    assert.throws(
      () =>
        verifyAiRuntime({
          aiRuntimeDir: runtimeDir,
          hostVersion: "2.4.5",
          expectedVersion: "2.4.5",
          expectedIntegrity: "sha512-right",
        }),
      /integrity mismatch/
    )

    // (4) A host/package version tie failure is rejected.
    writeFileSync(
      lockPath,
      JSON.stringify({
        packages: { "node_modules/@opencode/ai": { integrity: "sha512-right" } },
      })
    )
    assert.throws(
      () =>
        verifyAiRuntime({
          aiRuntimeDir: runtimeDir,
          hostVersion: "2.4.6",
          expectedVersion: "2.4.5",
          expectedIntegrity: "sha512-right",
        }),
      /does not match @opencode\/ai 2\.4\.5/
    )

    // (5) The fully tied runtime is accepted and reports every match.
    const runtime = verifyAiRuntime({
      aiRuntimeDir: runtimeDir,
      hostVersion: "2.4.5",
      expectedVersion: "2.4.5",
      expectedIntegrity: "sha512-right",
    })
    assert.equal(runtime.versionMatches, true)
    assert.equal(runtime.integrityMatches, true)
    assert.equal(runtime.hostVersionMatches, true)
    assert.equal(runtime.path, runtimeDir)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// --- dry-run and loopback paths are exercised end-to-end -------------------

test("runDryRun: validates the five sequences without a host, HTTP, or runtime", async () => {
  const summary = await runDryRun()
  assert.equal(summary.ok, true)
  assert.equal(summary.mode, "dry-run")
  assert.equal(summary.normalizationEqual, true)
  assert.equal(summary.warmupsExcluded, true)
  assert.deepEqual(summary.declaredRequestCounts, DECLARED_REQUEST_COUNTS)
  assert.deepEqual(summary.boardPlacement, { A: "front", B: "tail", C: "tail" })
  assert.ok(summary.stablePrefix.estimatedTokens > 0)
  // The dry-run never claims token equivalence or a cache benefit.
  assert.equal(summary.tokenEquivalence.verified, false)
})

test("loopback: captures sanitized requests, redacts credentials, and answers SSE", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "loopback-capture-"))
  const loopback = await startLoopback({ captureDir })
  try {
    const response = await fetch(`${loopback.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer super-secret",
        "x-api-key": "sk-secret",
      },
      body: JSON.stringify({ model: "probe-model", apiKey: "example-secret-in-body" }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    for (const event of [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]) {
      assert.match(text, new RegExp(`event: ${event}\\n`), `missing SSE event ${event}`)
    }

    // GET is answered without recording a stream body.
    const health = await fetch(`${loopback.url}/health`)
    assert.equal(health.status, 200)

    const files = readdirSync(captureDir).filter((name) => name.endsWith(".json"))
    assert.equal(files.length, 2, "every inbound request is captured")
    const captured = files.map((name) => JSON.parse(readFileSync(join(captureDir, name), "utf8")))
    const post = captured.find((record) => record.method === "POST")
    assert.ok(post, "POST capture present")
    assert.equal(post.headers.authorization, "[redacted]")
    assert.equal(post.headers["x-api-key"], "[redacted]")
    assert.match(post.body, /"apiKey"\s*:\s*"\[redacted\]"/)
    assert.doesNotMatch(post.body, /secret-in-body/)
    assert.ok(loopback.requests.every((r) => r.path.startsWith("/")))
  } finally {
    await loopback.close()
    rmSync(captureDir, { recursive: true, force: true })
  }
})

// --- lifecycle cache evidence gate ------------------------------------------

test("the real provider cache command stays separate from offline evaluations", async () => {
  const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(rootPackage.scripts["test:eval"], "node evals/lifecycle/runner.js")
  assert.equal(rootPackage.scripts["cache:seed"], "node scripts/packed-harness.js --seed")
  assert.equal(
    rootPackage.scripts["cache:seal:offline"],
    "node scripts/packed-harness.js --seal-offline"
  )
  const runner = readFileSync(new URL("../evals/lifecycle/runner.js", import.meta.url), "utf8")
  assert.doesNotMatch(runner, /cache-probe/)
  assert.doesNotMatch(runner, /npm cache add/)
  assert.doesNotMatch(runner, /OMAGENTS_CACHE_AUTHORIZED/)
})

test("the lifecycle cache gate requires pinned version, equivalence, interleaving, IO, and latency/cost", async () => {
  const { evaluateCacheEvidence } = await import("../evals/lifecycle/runner.js")
  const evidence = JSON.parse(
    readFileSync(
      new URL("../evals/lifecycle/fixtures/cache-evidence.json", import.meta.url),
      "utf8"
    )
  )
  const expectedModel = { id: "fixture-cache-model", version: "2026-01-01" }
  const valid = evaluateCacheEvidence(evidence, { expectedModel })
  assert.equal(valid.valid, true, valid.failures.join("\n"))
  assert.equal(valid.claimsImprovement, false)

  const unverified = structuredClone(evidence)
  unverified.tokenEquivalence = { verified: false, method: null, calibration: null }
  const rejected = evaluateCacheEvidence(unverified, { expectedModel })
  assert.equal(rejected.valid, false)
  assert.match(rejected.failures.join("\n"), /token equivalence/i)
  assert.equal(rejected.claimsImprovement, false)
})
