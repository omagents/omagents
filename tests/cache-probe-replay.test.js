import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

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

test("verifyAiRuntime: ties @opencode/ai to the local opencode host", () => {
  // This machine has the recorded runtime; the assertion pins the host tie.
  let runtime
  try {
    runtime = verifyAiRuntime()
  } catch (err) {
    // Only skip when the disposable runtime has not been installed.
    if (/not found at/.test(String(err?.message))) return
    throw err
  }
  assert.equal(runtime.actualVersion, runtime.hostSemver)
  assert.equal(runtime.hostVersionMatches, true)
})
