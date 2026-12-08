import assert from "node:assert/strict"
import { test } from "node:test"

import {
  classifyHint,
  evaluateGate,
  normalizeUsage,
  runTotals,
  summarizeArms,
} from "../scripts/cache-probe/analyze.mjs"

// ---------------------------------------------------------------------------
// Run-record shape (documented contract shared by analyze.mjs and Task 4):
//
//   request          = { warmup?: boolean, ttftMs?: number, usage: NormalizedUsage }
//   NormalizedUsage  = normalizeUsage(...) -> {
//     inputTokens?, outputTokens?, cacheReadTokens?, cacheWriteTokens?,
//     uncachedInputTokens?, totalTokens?
//   }
//   run record       = {
//     arm,          // "A" (baseline) | "B" | "C" | arbitrary candidate
//     sequence,     // "no-board" | "board-update" | "board-remove" |
//                   // "tool-append" | "fresh-turn"
//     id,           // unique run id
//     measured,     // runTotals(requests, prices) result, including the summed
//                   // measured cacheReadTokens
//     wholeRunCost, // cost including warm-ups (caller-supplied)
//     pairsWith,    // id of the paired Variant-A run, or null
//     cacheReadTokens, // legacy run-level fallback used only when measured
//                      // totals do not carry a cacheReadTokens sum
//   }
//
// runTotals completeness is price-aware: a measured request that omits
// cacheWriteTokens (or cacheReadTokens) is incomplete when the corresponding
// price is positive, because pricing the missing field as 0 would undercount
// cost. Zero/absent prices impose no requirement. Negative cache-read or
// cache-write tokens are invalid: they are never billed and make the run
// incomplete.
//
// summarizeArms(runs) -> {
//   groups:  Array<{ arm, sequence, runCount, complete,
//                    medianUncached, medianCost, medianTtft,
//                    medianWholeRunCost, totalCacheRead }>,
//   byKey:   { "<arm>|<sequence>": group },
//   runsById:{ [id]: run record },
// }
// ---------------------------------------------------------------------------

// --- median helper for expected values in tests ------------------------------
function median(xs) {
  const nums = xs.filter((x) => typeof x === "number" && Number.isFinite(x))
  if (nums.length === 0) return undefined
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// --- normalizeUsage ---------------------------------------------------------

test("normalizeUsage: Anthropic fields map with uncached === input_tokens", () => {
  const out = normalizeUsage(
    {
      input_tokens: 500,
      output_tokens: 80,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 200,
    },
    "anthropic"
  )
  assert.equal(out.inputTokens, 500)
  assert.equal(out.outputTokens, 80)
  assert.equal(out.cacheReadTokens, 300)
  assert.equal(out.cacheWriteTokens, 200)
  assert.equal(out.uncachedInputTokens, 500)
  assert.equal(out.totalTokens, undefined)
})

test("normalizeUsage: OpenAI cached tokens yield uncached = prompt - cached", () => {
  const out = normalizeUsage(
    {
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: 400 },
    },
    "openai"
  )
  assert.equal(out.inputTokens, 1000)
  assert.equal(out.outputTokens, 50)
  assert.equal(out.cacheReadTokens, 400)
  assert.equal(out.cacheWriteTokens, undefined)
  assert.equal(out.uncachedInputTokens, 600)
  assert.equal(out.totalTokens, 1050)
})

test("normalizeUsage: DeepSeek preserves hit/miss and never invents cacheWrite", () => {
  const out = normalizeUsage(
    { prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 },
    "deepseek"
  )
  assert.equal(out.cacheReadTokens, 700)
  assert.equal(out.uncachedInputTokens, 300)
  assert.equal(out.inputTokens, 1000)
  assert.equal(out.cacheWriteTokens, undefined)
  assert.equal(out.outputTokens, undefined)
})

test("normalizeUsage: a body with no usage yields all undefined", () => {
  const out = normalizeUsage({}, "anthropic")
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "uncachedInputTokens",
    "totalTokens",
  ]) {
    assert.equal(out[key], undefined, `expected ${key} to be undefined`)
  }
})

test("normalizeUsage: missing optional fields stay undefined, not zero", () => {
  const anthropic = normalizeUsage({ input_tokens: 100, output_tokens: 10 }, "anthropic")
  assert.equal(anthropic.cacheReadTokens, undefined)
  assert.equal(anthropic.cacheWriteTokens, undefined)
  assert.equal(anthropic.uncachedInputTokens, 100)

  // OpenAI with no cached_tokens -> uncached cannot be derived as zero.
  const openai = normalizeUsage({ prompt_tokens: 100, completion_tokens: 10 }, "openai")
  assert.equal(openai.cacheReadTokens, undefined)
  assert.equal(openai.uncachedInputTokens, undefined)
})

test("normalizeUsage: accepts a wrapper body carrying .usage", () => {
  const out = normalizeUsage(
    {
      usage: {
        prompt_tokens: 500,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 100 },
      },
    },
    "openai"
  )
  assert.equal(out.cacheReadTokens, 100)
  assert.equal(out.uncachedInputTokens, 400)
})

// --- classifyHint -----------------------------------------------------------

const MARKER = "OMAGENTS_CACHE_PROBE_7f3c"

test("classifyHint: finds cache_control attached to the marked block", () => {
  const wireBody = {
    model: "claude-test",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "prefix" },
          {
            type: "text",
            text: `${MARKER} stable probe payload`,
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
  }
  const r = classifyHint(wireBody, MARKER)
  assert.equal(r.markedTextFound, true)
  assert.equal(r.cacheControlFound, true)
  assert.deepEqual(r.cacheControlPositions, [JSON.stringify(wireBody).indexOf('"cache_control"')])
})

test("classifyHint: supported shape is marker inside a block's text with cache_control on that same block", () => {
  // This pins the documented assumption: the marker lives inside the `text`
  // string of a content block, and `cache_control` is a key of the same block
  // object. Sibling keys elsewhere in the body are outside the supported shape.
  const wireBody = JSON.stringify({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${MARKER} stable probe payload`,
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
  })
  const r = classifyHint(wireBody, MARKER)
  assert.equal(r.markedTextFound, true)
  assert.equal(r.cacheControlFound, true)
  assert.equal(r.cacheControlPositions.length, 1)
})

test("classifyHint: ignores cache_control elsewhere in the body", () => {
  const wireBody = {
    model: "claude-test",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: `${MARKER} stable probe payload` },
          { type: "tool_result", cache_control: { type: "ephemeral" } },
        ],
      },
    ],
  }
  const r = classifyHint(wireBody, MARKER)
  assert.equal(r.markedTextFound, true)
  assert.equal(r.cacheControlFound, false)
  assert.deepEqual(r.cacheControlPositions, [])
})

test("classifyHint: marker absent means no detections", () => {
  const wireBody = {
    messages: [
      { content: [{ type: "text", text: "no marker", cache_control: { type: "ephemeral" } }] },
    ],
  }
  const r = classifyHint(wireBody, MARKER)
  assert.equal(r.markedTextFound, false)
  assert.equal(r.cacheControlFound, false)
  assert.deepEqual(r.cacheControlPositions, [])
})

// --- runTotals --------------------------------------------------------------

const PRICES = { input: 1, cacheRead: 0.25, cacheWrite: 1.25, output: 15 } // per million

test("runTotals: sums measured requests and excludes warmups", () => {
  const requests = [
    { warmup: true, ttftMs: 9999, usage: { uncachedInputTokens: 10000, outputTokens: 10000 } },
    // Shape change: zero cache fields are now explicit because PRICES charge
    // cache reads/writes, and a missing priced field makes the run incomplete.
    {
      ttftMs: 100,
      usage: {
        uncachedInputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    {
      ttftMs: 300,
      usage: {
        uncachedInputTokens: 2000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    {
      ttftMs: 200,
      usage: {
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        uncachedInputTokens: 500,
        outputTokens: 50,
      },
    },
  ]
  const r = runTotals(requests, PRICES)
  assert.equal(r.uncachedInputTokens, 3500) // 1000 + 2000 + 500
  assert.equal(r.medianTtftMs, 200) // median of [100, 200, 300]
  assert.equal(r.complete, true)
  // cost = input(3500) + cacheRead(500)*0.25 + output(350)*15, per million
  const expected = (3500 * 1 + 500 * 0.25 + 350 * 15) / 1_000_000
  assert.ok(Math.abs(r.cost - expected) < 1e-12)
})

test("runTotals: positive cache-write price makes a missing cache-write field incomplete", () => {
  const requests = [
    { ttftMs: 100, usage: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 0 } },
  ]
  // cache_creation_input_tokens dropped -> can no longer be silently priced at 0.
  assert.equal(runTotals(requests, PRICES).complete, false)
  // An explicit zero is complete; so is a missing field when the price is zero.
  assert.equal(
    runTotals(
      [
        {
          ttftMs: 100,
          usage: {
            uncachedInputTokens: 1000,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      ],
      PRICES
    ).complete,
    true
  )
  assert.equal(runTotals(requests, { ...PRICES, cacheWrite: 0 }).complete, true)
})

test("runTotals: positive cache-read price makes a missing cache-read field incomplete", () => {
  const requests = [
    { ttftMs: 100, usage: { uncachedInputTokens: 1000, outputTokens: 100, cacheWriteTokens: 0 } },
  ]
  const prices = { ...PRICES, cacheWrite: 0 }
  assert.equal(runTotals(requests, prices).complete, false)
  assert.equal(
    runTotals(
      [
        {
          ttftMs: 100,
          usage: {
            uncachedInputTokens: 1000,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      ],
      prices
    ).complete,
    true
  )
  // Absent prices impose no completeness requirement.
  assert.equal(runTotals(requests, { input: 0, output: 0 }).complete, true)
})

test("runTotals: negative cache-read or cache-write tokens are invalid and unbilled", () => {
  const r = runTotals(
    [
      {
        ttftMs: 100,
        usage: {
          uncachedInputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: -500,
          cacheWriteTokens: -100,
        },
      },
    ],
    PRICES
  )
  assert.equal(r.complete, false)
  assert.equal(r.cacheReadTokens, 0)
  const expected = (1000 * 1 + 100 * 15) / 1_000_000
  assert.ok(Math.abs(r.cost - expected) < 1e-12, `cost ${r.cost} != ${expected}`)
})

test("runTotals: reports the summed measured cache-read tokens", () => {
  const r = runTotals(
    [
      {
        warmup: true,
        ttftMs: 1,
        usage: {
          uncachedInputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 9000,
          cacheWriteTokens: 0,
        },
      },
      {
        ttftMs: 100,
        usage: {
          uncachedInputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: 300,
          cacheWriteTokens: 0,
        },
      },
      {
        ttftMs: 100,
        usage: {
          uncachedInputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
        },
      },
    ],
    PRICES
  )
  assert.equal(r.cacheReadTokens, 500)
})

test("runTotals: incomplete when a measured request lacks usage or ttft", () => {
  const incomplete = runTotals(
    [
      { ttftMs: 100, usage: { uncachedInputTokens: 1000, outputTokens: 100 } },
      { ttftMs: undefined, usage: { uncachedInputTokens: undefined, outputTokens: undefined } },
    ],
    PRICES
  )
  assert.equal(incomplete.complete, false)
})

// --- summarizeArms ----------------------------------------------------------

test("summarizeArms: medians are over per-run totals, not pooled requests", () => {
  // Two runs with uneven request counts; pooled per-request median != per-run median.
  const runs = [
    makeRun("A", "board-update", "a1", { uncached: 100, cost: 10, ttft: 100 }),
    makeRun("A", "board-update", "a2", { uncached: 100, cost: 10, ttft: 100 }),
  ]
  // Run a1 has one huge request (100), run a2 has two tiny requests (10 each).
  // Pooled median over [100, 10, 10] = 10; per-run totals are [100, 20], median = 60.
  runs[0].measured.uncachedInputTokens = 100
  runs[1].measured.uncachedInputTokens = 20
  const summary = summarizeArms(runs)
  const g = summary.byKey["A|board-update"]
  assert.equal(g.medianUncached, 60, "median must be over run totals (60), not pooled (10)")
})

test("summarizeArms: groups by arm and sequence and reports cache reads", () => {
  const runs = [
    makeRun("A", "board-update", "a1", { uncached: 1000, cost: 10, ttft: 100, cacheRead: 0 }),
    makeRun("B", "board-update", "b1", {
      uncached: 700,
      cost: 8,
      ttft: 105,
      cacheRead: 300,
      pairsWith: "a1",
    }),
  ]
  const summary = summarizeArms(runs)
  assert.equal(summary.groups.length, 2)
  assert.equal(summary.byKey["A|board-update"].medianUncached, 1000)
  assert.equal(summary.byKey["B|board-update"].totalCacheRead, 300)
  assert.equal(summary.runsById.b1.pairsWith, "a1")
})

test("summarizeArms: total cache reads prefer measured totals and fall back to the run field", () => {
  const runs = [
    {
      arm: "B",
      sequence: "board-update",
      id: "b1",
      measured: {
        uncachedInputTokens: 700,
        cost: 8,
        medianTtftMs: 100,
        complete: true,
        cacheReadTokens: 300,
      },
      wholeRunCost: 9,
      pairsWith: null,
      cacheReadTokens: 999, // must be ignored in favour of the measured total
    },
    {
      arm: "B",
      sequence: "board-update",
      id: "b2",
      measured: { uncachedInputTokens: 700, cost: 8, medianTtftMs: 100, complete: true },
      wholeRunCost: 9,
      pairsWith: null,
      cacheReadTokens: 123, // legacy fallback
    },
  ]
  const summary = summarizeArms(runs)
  assert.equal(summary.byKey["B|board-update"].totalCacheRead, 423)
})

// --- evaluateGate -----------------------------------------------------------

test("evaluateGate: fails when cache reads are absent", () => {
  const s = buildGateFixture({ bCacheRead: 0 })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /cache-read/.test(f)))
})

test("evaluateGate: fails when uncached input improves by exactly 19%", () => {
  // baseline 1000 -> candidate 810 == (1000-810)/1000 = 0.19 improvement.
  const s = buildGateFixture({ bUncached: 810 })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /uncached/.test(f)))
})

test("evaluateGate: fails when cost improves by exactly 9%", () => {
  // baseline 10 -> candidate 9.1 == (10-9.1)/10 = 0.09 improvement.
  const s = buildGateFixture({ bCost: 9.1 })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /cost/.test(f)))
})

test("evaluateGate: fails when fewer than four of five pairs improve", () => {
  const s = buildGateFixture({ improvedPairs: 3 })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /[Pp]air/.test(f)))
})

test("evaluateGate: fails when only four paired runs exist even if all improve", () => {
  // A 4-of-4 sample must not be mistaken for a legitimate 4-of-5 result.
  const s = buildGateFixture({ pairs: 4 })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /only 4 of 4 paired runs improve \(need >= 4 of 5\)/.test(f)))
})

test("evaluateGate: an incomplete candidate group fails closed", () => {
  const s = buildGateFixture({ candidateComplete: false })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.includes("B|board-update group incomplete"), r.failures.join("; "))
  assert.ok(r.failures.includes("B|tool-append group incomplete"), r.failures.join("; "))
})

test("evaluateGate: an incomplete baseline group fails closed", () => {
  const s = buildGateFixture({})
  s.byKey["A|board-update"].complete = false
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.includes("A|board-update group incomplete"), r.failures.join("; "))
})

test("evaluateGate: a missing TTFT median fails instead of being skipped", () => {
  const s = buildGateFixture({})
  s.byKey["B|board-update"].medianTtft = undefined
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(
    r.failures.some((f) => /B on board-update: median TTFT is missing/.test(f)),
    r.failures.join("; ")
  )
})

test("evaluateGate: a missing whole-run cost median fails instead of being skipped", () => {
  const s = buildGateFixture({})
  s.byKey["B|board-update"].medianWholeRunCost = undefined
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(
    r.failures.some((f) => /B on board-update: median whole-run cost is missing/.test(f)),
    r.failures.join("; ")
  )
})

test("evaluateGate: a missing no-Board cost median fails explicitly", () => {
  const s = buildGateFixture({})
  s.byKey["B|no-board"].medianCost = undefined
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(
    r.failures.some((f) => /B: no-Board control cost is missing/.test(f)),
    r.failures.join("; ")
  )
})

test("evaluateGate: a missing no-Board TTFT median fails explicitly", () => {
  const s = buildGateFixture({})
  s.byKey["B|no-board"].medianTtft = undefined
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(
    r.failures.some((f) => /B: no-Board control TTFT is missing/.test(f)),
    r.failures.join("; ")
  )
})

test("evaluateGate: an incomplete candidate no-Board group fails closed", () => {
  const s = buildGateFixture({})
  s.byKey["B|no-board"].complete = false
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.includes("B|no-board group incomplete"), r.failures.join("; "))
})

test("evaluateGate: an incomplete baseline no-Board control fails closed", () => {
  const s = buildGateFixture({})
  s.byKey["A|no-board"].complete = false
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.includes("A|no-board group incomplete"), r.failures.join("; "))
})

test("evaluateGate: fails when TTFT regresses by more than 10%", () => {
  // baseline 100 -> candidate 111 == 11% regression.
  const s = buildGateFixture({ bTtft: 111 })
  const r = evaluateGate(s)
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /TTFT|ttft/.test(f)))
})

test("evaluateGate: uncached input exactly 20% improvement passes", () => {
  const r = evaluateGate(buildGateFixture({ bUncached: 800 }))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
})

test("evaluateGate: measured cost exactly 10% improvement passes", () => {
  const r = evaluateGate(buildGateFixture({ bCost: 9 }))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
})

test("evaluateGate: exactly four of five improving pairs passes", () => {
  const r = evaluateGate(buildGateFixture({ improvedPairs: 4 }))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
})

test("evaluateGate: primary-sequence TTFT exactly +10% passes", () => {
  const r = evaluateGate(buildGateFixture({ bTtft: 110 }))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
})

test("evaluateGate: no-Board cost exactly +5% passes", () => {
  const r = evaluateGate(buildGateFixture({ noBoardCost: 10.5 }))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
})

test("evaluateGate: no-Board cost above +5% fails", () => {
  const r = evaluateGate(buildGateFixture({ noBoardCost: 10.6 }))
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /B: no-Board control cost/.test(f) && /5%/.test(f)))
})

test("evaluateGate: no-Board TTFT exactly +10% passes", () => {
  const r = evaluateGate(buildGateFixture({ noBoardTtft: 110 }))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
})

test("evaluateGate: no-Board TTFT above +10% fails", () => {
  const r = evaluateGate(buildGateFixture({ noBoardTtft: 111 }))
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /B: no-Board control TTFT/.test(f) && /10%/.test(f)))
})

test("evaluateGate: missing no-Board baseline fails closed", () => {
  const runs = []
  const aIds = {}
  // A on primary sequences only; no A|no-board baseline.
  for (const seq of PRIMARY) {
    aIds[seq] = []
    for (let i = 0; i < 5; i++) {
      aIds[seq].push(`A|${seq}|${i}`)
      runs.push(
        makeRun("A", seq, aIds[seq][i], {
          uncached: 1000,
          cost: 10,
          ttft: 100,
          wholeRunCost: 12,
          cacheRead: 0,
        })
      )
    }
  }
  seedCandidate(runs, "B", aIds)
  const r = evaluateGate(summarizeArms(runs))
  assert.equal(r.passed, false)
  assert.ok(r.failures.some((f) => /no-Board control: missing/.test(f)))
})

test("evaluateGate: no candidate arms fails with an explicit message", () => {
  const runs = [
    makeRun("A", "board-update", "a1", {
      uncached: 1000,
      cost: 10,
      ttft: 100,
      wholeRunCost: 12,
      cacheRead: 0,
    }),
  ]
  const r = evaluateGate(summarizeArms(runs))
  assert.equal(r.passed, false)
  assert.deepEqual(r.passingArms, [])
  assert.deepEqual(r.failures, ["no candidate arms"])
})

test("evaluateGate: a passing B is not discarded when C fails", () => {
  const runs = []
  const aIds = seedBaseline(runs)
  seedCandidate(runs, "B", aIds) // satisfies every threshold
  seedCandidate(runs, "C", aIds, { cost: 9.2 }) // 8% cost improvement < 10%
  const r = evaluateGate(summarizeArms(runs))
  assert.equal(r.passed, true)
  assert.deepEqual(r.passingArms, ["B"])
  assert.ok(r.failures.some((f) => /C on (board-update|tool-append): median measured cost/.test(f)))
  assert.ok(!r.failures.some((f) => f.startsWith("B ")), "B must have no failures")
})

test("evaluateGate: passes a fixture that meets every threshold", () => {
  const r = evaluateGate(buildGateFixture({}))
  assert.equal(r.passed, true, `failures: ${r.failures.join("; ")}`)
  assert.deepEqual(r.failures, [])
  assert.deepEqual(r.passingArms, ["B"])
})

test("evaluateGate: a pairsWith baseline on a different sequence does not count", () => {
  const runs = []
  const aIds = seedBaseline(runs)
  seedCandidate(runs, "B", aIds, {})
  // Point every board-update candidate's baseline at an arm-A run from a
  // different sequence. Same arm but wrong sequence must be skipped: those
  // baselines are not genuine pairs for this sequence.
  for (const run of runs) {
    if (run.arm === "B" && run.sequence === "board-update") {
      run.pairsWith = aIds["tool-append"][0]
    }
  }
  const r = evaluateGate(summarizeArms(runs))
  assert.equal(r.passed, false)
  assert.ok(
    r.failures.some((f) =>
      /B on board-update: only 0 of 0 paired runs improve \(need >= 4 of 5\)/.test(f)
    ),
    `failures: ${r.failures.join("; ")}`
  )
})

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeRun(
  arm,
  sequence,
  id,
  {
    uncached = 0,
    cost = 0,
    ttft = 0,
    wholeRunCost = 0,
    cacheRead = 0,
    pairsWith = null,
    complete = true,
  } = {}
) {
  return {
    arm,
    sequence,
    id,
    measured: {
      uncachedInputTokens: uncached,
      cost,
      medianTtftMs: ttft,
      complete,
    },
    wholeRunCost,
    pairsWith,
    cacheReadTokens: cacheRead,
  }
}

const PRIMARY = ["board-update", "tool-append"]

const A_NOBOARD_BASE = { uncached: 1000, cost: 10, ttft: 100, wholeRunCost: 12, cacheRead: 0 }

/** Seed five Variant-A runs per primary sequence, plus the A|no-board baseline. */
function seedBaseline(runs) {
  const aIds = {}
  for (const seq of PRIMARY) {
    aIds[seq] = []
    for (let i = 0; i < 5; i++) {
      const id = `A|${seq}|${i}`
      aIds[seq].push(id)
      runs.push(
        makeRun("A", seq, id, {
          uncached: 1000,
          cost: 10,
          ttft: 100,
          wholeRunCost: 12,
          cacheRead: 0,
        })
      )
    }
  }
  runs.push(makeRun("A", "no-board", "A|no-board|0", A_NOBOARD_BASE))
  return aIds
}

/** Seed a candidate arm's paired runs (5 per primary sequence) plus its no-board run. */
function seedCandidate(
  runs,
  arm,
  aIds,
  {
    uncached = 700, // 30% < 1000 baseline
    cost = 8, // 20% < 10 baseline
    ttft = 105, // 5% regression < 10%
    wholeRunCost = 11, // < 12 baseline (no increase)
    cacheRead = 300,
    improvedPairs = 5,
    pairs = 5,
    complete = true,
    noBoardCost = 10, // identical to A|no-board
    noBoardTtft = 100, // identical to A|no-board
  } = {}
) {
  for (const seq of PRIMARY) {
    for (let i = 0; i < pairs; i++) {
      // Only the first `improvedPairs` runs beat A on uncached input.
      const improved = i < improvedPairs
      runs.push(
        makeRun(arm, seq, `${arm}|${seq}|${i}`, {
          uncached: improved ? uncached : 1001,
          cost,
          ttft,
          wholeRunCost,
          cacheRead,
          complete,
          pairsWith: aIds[seq][i],
        })
      )
    }
  }
  runs.push(
    makeRun(arm, "no-board", `${arm}|no-board|0`, {
      uncached: 1000,
      cost: noBoardCost,
      ttft: noBoardTtft,
      wholeRunCost: 10,
      cacheRead: 0,
    })
  )
}

/**
 * Build a single-candidate (Variant B) summary. Defaults satisfy every
 * threshold. Override one knob to drive a specific failure.
 */
function buildGateFixture({
  bUncached,
  bCost,
  bTtft,
  bWholeRunCost,
  bCacheRead,
  improvedPairs,
  pairs,
  candidateComplete,
  noBoardCost,
  noBoardTtft,
} = {}) {
  const runs = []
  const aIds = seedBaseline(runs)
  seedCandidate(runs, "B", aIds, {
    uncached: bUncached,
    cost: bCost,
    ttft: bTtft,
    wholeRunCost: bWholeRunCost,
    cacheRead: bCacheRead,
    improvedPairs,
    pairs,
    complete: candidateComplete,
    noBoardCost,
    noBoardTtft,
  })
  return summarizeArms(runs)
}
