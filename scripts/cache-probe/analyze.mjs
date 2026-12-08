// Pure usage normalization and cache-experiment gate evaluation.
//
// This module has no I/O, no network, and no product-code dependencies. It is
// consumed by the disposable cache-probe harness (Task 4) and unit-tested by
// tests/cache-probe.test.js.
//
// Documented run-record shape is kept in sync with the test file; see the
// header comment in tests/cache-probe.test.js.

// Fixed gate thresholds (from the plan; do not change without updating tests).
const UNCACHED_IMPROVEMENT = 0.2 // >= 20% reduction vs Variant A
const COST_IMPROVEMENT = 0.1 // >= 10% reduction after cache-write charges
const TTFT_REGRESSION = 0.1 // <= 10% regression
const MIN_PAIRED_RUNS = 5 // denominator required for the paired comparison
const MIN_IMPROVING_PAIRS = 4 // of five paired runs
const NOBOARD_COST_BOUND = 0.05 // no-Board control cost <= +5%
const NOBOARD_TTFT_BOUND = 0.1 // no-Board control TTFT <= +10%

const BASELINE_ARM = "A"
const PRIMARY_SEQUENCES = ["board-update", "tool-append"]

// ---------------------------------------------------------------------------
// normalizeUsage(body, protocol)
// ---------------------------------------------------------------------------

const isNum = (v) => typeof v === "number" && Number.isFinite(v)

const usageFrom = (body) => {
  if (body && typeof body === "object" && body.usage && typeof body.usage === "object") {
    return body.usage
  }
  return body && typeof body === "object" ? body : undefined
}

export function normalizeUsage(body, protocol) {
  const out = {}
  const u = usageFrom(body)
  if (!u) return out

  const pick = (key) => (isNum(u[key]) ? u[key] : undefined)

  if (protocol === "anthropic") {
    // Anthropic's input_tokens is the uncached (excluded-from-cache) count;
    // cache reads/writes are billed separately.
    out.inputTokens = pick("input_tokens")
    out.outputTokens = pick("output_tokens")
    out.cacheReadTokens = pick("cache_read_input_tokens")
    out.cacheWriteTokens = pick("cache_creation_input_tokens")
    out.uncachedInputTokens = pick("input_tokens")
    out.totalTokens = pick("total_tokens")
  } else if (protocol === "openai") {
    const prompt = pick("prompt_tokens")
    const cached =
      u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
        ? isNum(u.prompt_tokens_details.cached_tokens)
          ? u.prompt_tokens_details.cached_tokens
          : undefined
        : undefined
    out.inputTokens = prompt
    out.outputTokens = pick("completion_tokens")
    out.cacheReadTokens = cached
    out.uncachedInputTokens = isNum(prompt) && isNum(cached) ? prompt - cached : undefined
    out.totalTokens = pick("total_tokens")
  } else if (protocol === "deepseek") {
    const hit = pick("prompt_cache_hit_tokens")
    const miss = pick("prompt_cache_miss_tokens")
    out.inputTokens = pick("prompt_tokens") ?? (isNum(hit) && isNum(miss) ? hit + miss : undefined)
    out.outputTokens = pick("completion_tokens")
    out.cacheReadTokens = hit
    out.uncachedInputTokens = miss
    out.totalTokens = pick("total_tokens")
    // DeepSeek reports no cache-write field; it is never invented.
  } else {
    return out
  }

  return out
}

// ---------------------------------------------------------------------------
// classifyHint(wireBody, marker)
// ---------------------------------------------------------------------------

function findOccurrences(json, needle) {
  const out = []
  let idx = json.indexOf(needle, 0)
  while (idx !== -1) {
    out.push(idx)
    idx = json.indexOf(needle, idx + needle.length)
  }
  return out
}

// Return the [open, close] span of the nearest JSON object/array literal that
// encloses `idx`. Braces inside string values are ignored.
function enclosingLiteral(json, idx) {
  // Innermost open bracket that still wraps `idx`.
  let inString = false
  const stack = []
  for (let i = 0; i <= idx; i++) {
    const ch = json[i]
    if (inString) {
      if (ch === "\\") i++
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{" || ch === "[") stack.push(i)
    else if (ch === "}" || ch === "]") stack.pop()
  }
  const open = stack.length > 0 ? stack[stack.length - 1] : -1
  if (open === -1) return [-1, -1]

  // Find its matching close.
  inString = false
  const st = []
  for (let i = open; i < json.length; i++) {
    const ch = json[i]
    if (inString) {
      if (ch === "\\") i++
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{" || ch === "[") st.push(ch)
    else if (ch === "}" || ch === "]") {
      st.pop()
      if (st.length === 0) return [open, i]
    }
  }
  return [open, json.length - 1]
}

// Supported shape (this is intentionally a heuristic, not a JSON parser):
// the marker appears inside the `text` string of a content block, and
// `cache_control` is a key of that same block object. A marker in a different
// sibling value (for example a string `content` next to `cache_control`) is
// outside the supported shape and may produce a false positive.
export function classifyHint(wireBody, marker) {
  if (typeof marker !== "string" || marker.length === 0) {
    return { markedTextFound: false, cacheControlFound: false, cacheControlPositions: [] }
  }
  const json = typeof wireBody === "string" ? wireBody : JSON.stringify(wireBody)
  const markerPositions = findOccurrences(json, marker)
  const markedTextFound = markerPositions.length > 0
  const cacheControlPositions = []

  for (const m of markerPositions) {
    const [open, close] = enclosingLiteral(json, m)
    if (open === -1 || close === -1 || close <= m) continue
    const block = json.slice(open, close + 1)
    for (const pos of findOccurrences(block, '"cache_control"')) {
      cacheControlPositions.push(open + pos)
    }
  }

  const unique = [...new Set(cacheControlPositions)].sort((a, b) => a - b)
  return {
    markedTextFound,
    cacheControlFound: unique.length > 0,
    cacheControlPositions: unique,
  }
}

// ---------------------------------------------------------------------------
// runTotals(requests, prices)
// ---------------------------------------------------------------------------

function median(xs) {
  const nums = xs.filter(isNum)
  if (nums.length === 0) return undefined
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

const ONE_MILLION = 1_000_000

// Completeness is price-aware. When a cache price is positive, a measured
// request that omits that token count cannot be priced correctly (it would be
// silently billed as zero), so the run is marked incomplete. Absent or zero
// prices impose no requirement. Negative cache-read/cache-write counts are
// invalid input: they are never billed and also make the run incomplete.
export function runTotals(requests, prices) {
  const measured = requests.filter((r) => r.warmup !== true)
  let uncachedInputTokens = 0
  let cacheReadTokens = 0
  let cost = 0
  const ttfts = []
  let complete = measured.length > 0

  const price = (key) => (isNum(prices[key]) ? prices[key] : 0)
  const requireCacheRead = price("cacheRead") > 0
  const requireCacheWrite = price("cacheWrite") > 0

  for (const r of measured) {
    const usage = r.usage || {}
    const uncached = usage.uncachedInputTokens
    const output = usage.outputTokens
    const cacheRead = usage.cacheReadTokens
    const cacheWrite = usage.cacheWriteTokens
    const ttft = r.ttftMs

    if (!isNum(uncached)) complete = false
    if (!isNum(output)) complete = false
    if (!isNum(ttft)) complete = false
    if (requireCacheRead && !isNum(cacheRead)) complete = false
    if (requireCacheWrite && !isNum(cacheWrite)) complete = false

    let billedCacheRead = 0
    if (isNum(cacheRead)) {
      if (cacheRead < 0) complete = false
      else {
        billedCacheRead = cacheRead
        cacheReadTokens += cacheRead
      }
    }

    let billedCacheWrite = 0
    if (isNum(cacheWrite)) {
      if (cacheWrite < 0) complete = false
      else billedCacheWrite = cacheWrite
    }

    uncachedInputTokens += isNum(uncached) ? uncached : 0
    cost +=
      (isNum(uncached) ? uncached : 0) * price("input") +
      billedCacheRead * price("cacheRead") +
      billedCacheWrite * price("cacheWrite") +
      (isNum(output) ? output : 0) * price("output")

    if (isNum(ttft)) ttfts.push(ttft)
  }

  return {
    uncachedInputTokens,
    cacheReadTokens,
    cost: cost / ONE_MILLION,
    medianTtftMs: median(ttfts),
    complete,
  }
}

// ---------------------------------------------------------------------------
// summarizeArms(runs)
// ---------------------------------------------------------------------------

export function summarizeArms(runs) {
  const groupsByName = new Map()
  const runsById = {}

  for (const run of runs) {
    runsById[run.id] = run
    const key = `${run.arm}|${run.sequence}`
    let g = groupsByName.get(key)
    if (!g) {
      g = {
        arm: run.arm,
        sequence: run.sequence,
        runCount: 0,
        complete: true,
        uncached: [],
        cost: [],
        ttft: [],
        wholeRunCost: [],
        totalCacheRead: 0,
      }
      groupsByName.set(key, g)
    }
    const m = run.measured || {}
    g.runCount++
    if (m.complete === false) g.complete = false
    g.uncached.push(m.uncachedInputTokens)
    g.cost.push(m.cost)
    g.ttft.push(m.medianTtftMs)
    g.wholeRunCost.push(run.wholeRunCost)
    // Prefer the sum measured by runTotals; keep the run-level field as a
    // fallback for callers that still supply it directly.
    const measuredCacheRead = isNum(m.cacheReadTokens) ? m.cacheReadTokens : run.cacheReadTokens
    if (isNum(measuredCacheRead)) {
      if (measuredCacheRead < 0) g.complete = false
      else g.totalCacheRead += measuredCacheRead
    }
  }

  const groups = [...groupsByName.values()]
    .sort((a, b) =>
      a.arm === b.arm ? a.sequence.localeCompare(b.sequence) : a.arm.localeCompare(b.arm)
    )
    .map((g) => ({
      arm: g.arm,
      sequence: g.sequence,
      runCount: g.runCount,
      complete: g.complete,
      medianUncached: median(g.uncached),
      medianCost: median(g.cost),
      medianTtft: median(g.ttft),
      medianWholeRunCost: median(g.wholeRunCost),
      totalCacheRead: g.totalCacheRead,
    }))

  const byKey = {}
  for (const g of groups) byKey[`${g.arm}|${g.sequence}`] = g

  return { groups, byKey, runsById }
}

// ---------------------------------------------------------------------------
// evaluateGate(summary)
// ---------------------------------------------------------------------------

const improvementRatio = (base, cand) => {
  if (!isNum(base) || !isNum(cand)) return null
  if (base === 0) return cand === 0 ? 0 : -1
  return (base - cand) / base
}

export function evaluateGate(summary) {
  const { byKey, runsById } = summary
  const candidateArms = [
    ...new Set(summary.groups.filter((g) => g.arm !== BASELINE_ARM).map((g) => g.arm)),
  ]

  if (candidateArms.length === 0) {
    return { passed: false, passingArms: [], failures: ["no candidate arms"] }
  }

  const armFailures = {}
  for (const arm of candidateArms) armFailures[arm] = []

  // Gates 1-4, judged independently per candidate arm on each primary sequence.
  for (const arm of candidateArms) {
    for (const seq of PRIMARY_SEQUENCES) {
      const cand = byKey[`${arm}|${seq}`]
      const base = byKey[`${BASELINE_ARM}|${seq}`]
      const prefix = `${arm} on ${seq}`

      if (!cand || !base) {
        armFailures[arm].push(`${prefix}: missing candidate or baseline group`)
        continue
      }

      // Any group feeding a comparison must itself be complete; otherwise the
      // comparison cannot be trusted and must fail rather than be skipped.
      let incomplete = false
      if (cand.complete === false) {
        armFailures[arm].push(`${cand.arm}|${cand.sequence} group incomplete`)
        incomplete = true
      }
      if (base.complete === false) {
        armFailures[arm].push(`${base.arm}|${base.sequence} group incomplete`)
        incomplete = true
      }
      if (incomplete) continue

      // Gate 1: this arm must have its own cache-read evidence.
      if (cand.totalCacheRead <= 0) {
        armFailures[arm].push(`${prefix}: no cache-read evidence`)
      }

      // Gate 2: uncached-input median improvement >= 20% versus Variant A.
      const uncached = improvementRatio(base.medianUncached, cand.medianUncached)
      if (uncached === null || uncached < UNCACHED_IMPROVEMENT) {
        armFailures[arm].push(
          `${prefix}: median uncached input does not improve by >= 20% (${uncached})`
        )
      }

      // Gate 2 (paired): at least four of five valid paired runs improve.
      const { improving, pairs } = pairedImproving(arm, seq, runsById)
      if (pairs < MIN_PAIRED_RUNS || improving < MIN_IMPROVING_PAIRS) {
        armFailures[arm].push(
          `${prefix}: only ${improving} of ${pairs} paired runs improve (need >= ${MIN_IMPROVING_PAIRS} of ${MIN_PAIRED_RUNS})`
        )
      }

      // Gate 3: median measured cost improves >= 10%, whole-run cost does not rise.
      const cost = improvementRatio(base.medianCost, cand.medianCost)
      if (cost === null || cost < COST_IMPROVEMENT) {
        armFailures[arm].push(
          `${prefix}: median measured cost does not improve by >= 10% (${cost})`
        )
      }
      if (!isNum(base.medianWholeRunCost) || !isNum(cand.medianWholeRunCost)) {
        armFailures[arm].push(`${prefix}: median whole-run cost is missing`)
      } else if (cand.medianWholeRunCost > base.medianWholeRunCost) {
        armFailures[arm].push(`${prefix}: median whole-run cost increases`)
      }

      // Gate 4: median of per-run TTFT medians regresses by no more than 10%.
      if (!isNum(base.medianTtft) || !isNum(cand.medianTtft)) {
        armFailures[arm].push(`${prefix}: median TTFT is missing`)
      } else if (cand.medianTtft > base.medianTtft * (1 + TTFT_REGRESSION)) {
        armFailures[arm].push(`${prefix}: median TTFT regresses by more than 10%`)
      }
    }
  }

  // Gate 5: no-Board control. Each candidate arm's `<arm>|no-board` group is
  // compared to `A|no-board`; on that sequence every variant produces identical
  // traffic, so any measured difference is harness/wiring noise.
  const controlBase = byKey[`${BASELINE_ARM}|no-board`]
  const armsWithNoBoard = candidateArms.filter((arm) => byKey[`${arm}|no-board`])
  const failures = []

  if (!controlBase || armsWithNoBoard.length === 0) {
    // Fail closed: the control cannot be evaluated without a baseline or any
    // candidate no-board group.
    failures.push("no-Board control: missing")
    for (const arm of candidateArms) {
      armFailures[arm].push(`${arm}: no-Board control missing`)
    }
  } else {
    for (const arm of candidateArms) {
      const cand = byKey[`${arm}|no-board`]
      if (!cand) {
        armFailures[arm].push(`${arm}: no-Board control missing`)
        continue
      }

      // The control is only meaningful when both no-Board groups are complete.
      let incomplete = false
      if (controlBase.complete === false) {
        armFailures[arm].push(`${controlBase.arm}|${controlBase.sequence} group incomplete`)
        incomplete = true
      }
      if (cand.complete === false) {
        armFailures[arm].push(`${cand.arm}|${cand.sequence} group incomplete`)
        incomplete = true
      }
      if (incomplete) continue

      if (!isNum(cand.medianCost) || !isNum(controlBase.medianCost)) {
        armFailures[arm].push(`${arm}: no-Board control cost is missing`)
      } else if (cand.medianCost > controlBase.medianCost * (1 + NOBOARD_COST_BOUND)) {
        armFailures[arm].push(`${arm}: no-Board control cost increases by more than 5%`)
      }
      if (!isNum(cand.medianTtft) || !isNum(controlBase.medianTtft)) {
        armFailures[arm].push(`${arm}: no-Board control TTFT is missing`)
      } else if (cand.medianTtft > controlBase.medianTtft * (1 + NOBOARD_TTFT_BOUND)) {
        armFailures[arm].push(`${arm}: no-Board control TTFT regresses by more than 10%`)
      }
    }
  }

  for (const arm of candidateArms) {
    failures.push(...armFailures[arm])
  }

  const passingArms = candidateArms.filter((arm) => armFailures[arm].length === 0)

  return { passed: passingArms.length > 0, passingArms, failures }
}

function pairedImproving(arm, sequence, runsById) {
  let improving = 0
  let pairs = 0
  for (const run of Object.values(runsById)) {
    if (run.arm !== arm || run.sequence !== sequence) continue
    if (!run.pairsWith) continue
    const base = runsById[run.pairsWith]
    // Only genuine candidate-to-Variant-A pairs on the same sequence with
    // complete, numeric totals count toward the denominator.
    if (!base || base.arm !== BASELINE_ARM || base.sequence !== sequence) continue
    if (!run.measured || run.measured.complete !== true) continue
    if (!base.measured || base.measured.complete !== true) continue
    const a = run.measured.uncachedInputTokens
    const b = base.measured.uncachedInputTokens
    if (!isNum(a) || !isNum(b)) continue
    pairs++
    if (a < b) improving++
  }
  return { improving, pairs }
}
