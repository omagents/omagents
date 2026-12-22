import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const RUNNER = path.join(ROOT, "evals", "lifecycle", "runner.js")
const CASES = path.join(ROOT, "evals", "lifecycle", "cases.json")
const SCHEMA = path.join(ROOT, "evals", "lifecycle", "schema.json")

async function lifecycle() {
  return import("../evals/lifecycle/runner.js")
}

function makeOutput(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-lifecycle-eval-"))
  // A sample leaves the Board Service it started behind, and that service owns
  // files inside this directory: Windows refuses to delete them (EPERM) and
  // macOS can report ENOTEMPTY. Stop the services first, then remove.
  t.after(() => removeTempProfile(directory))
  return directory
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...(options.env ?? {}) },
  })
}

// --- corpus and schema ------------------------------------------------------

test("lifecycle corpus validates against the versioned schema", async (t) => {
  const { loadLifecycleCases, validateAgainstSchema } = await lifecycle()
  const schema = readJson(SCHEMA)
  const corpus = readJson(CASES)
  assert.equal(schema.$id, "https://omagents.dev/schemas/lifecycle-eval-v1.json")
  assert.equal(schema.$defs?.case?.properties?.suite?.enum?.length, 3)
  assert.deepEqual(
    [...schema.$defs.host.enum].sort(),
    ["codex", "core", "dsh", "opencode-v2", "pi"].sort()
  )
  assert.doesNotThrow(() => validateAgainstSchema(corpus, schema))
  const loaded = loadLifecycleCases({ root: ROOT })
  assert.equal(loaded.schemaVersion, 1)
  assert.equal(loaded.cases.length, 18)
  const ids = loaded.cases.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length, "case ids must be unique")
})

test("the corpus covers startup, settlement, cancel, reaping, restart, watch, overflow, schema and authorization", async () => {
  const { loadLifecycleCases } = await lifecycle()
  const scenarios = new Set(loadLifecycleCases({ root: ROOT }).cases.map((entry) => entry.scenario))
  for (const scenario of [
    "pi-startup",
    "pi-settlement",
    "pi-cancellation",
    "pi-restart",
    "runner-settlement",
    "runner-output-overflow",
    "runner-reaping",
    "watch-projection",
    "snapshot-schema-rejection",
    "authorization-violation",
    "cache-evidence",
    "core-retention-queue",
    "core-artifact-gc-quiescence",
  ]) {
    assert.ok(scenarios.has(scenario), `missing core scenario ${scenario}`)
  }
  const lsp = loadLifecycleCases({ root: ROOT }).cases.filter((entry) =>
    entry.suite.startsWith("lsp-")
  )
  assert.deepEqual(lsp.map((entry) => entry.suite).sort(), [
    "lsp-navigation",
    "lsp-navigation",
    "lsp-navigation",
    "lsp-recovery",
    "lsp-recovery",
  ])
})

test("malformed corpus content is rejected before any scenario runs", async () => {
  const { validateAgainstSchema } = await lifecycle()
  const schema = readJson(SCHEMA)
  const corpus = readJson(CASES)
  const broken = structuredClone(corpus)
  broken.cases[0].suite = "unknown-suite"
  assert.throws(() => validateAgainstSchema(broken, schema), /suite|enum/i)

  const duplicated = structuredClone(corpus)
  duplicated.cases.push(structuredClone(duplicated.cases[0]))
  const { loadLifecycleCases } = await lifecycle()
  assert.throws(() => loadLifecycleCases({ root: ROOT, cases: duplicated.cases }), /duplicate/i)
})

// --- core suite -------------------------------------------------------------

test("default core suite runs every sample, passes at first attempt, and emits trace/metrics/validity", async (t) => {
  const output = makeOutput(t)
  const { runLifecycleEval, loadLifecycleCases } = await lifecycle()
  const expectedFailureClasses = new Map(
    loadLifecycleCases({ root: ROOT }).cases.map((entry) => [
      entry.id,
      entry.expect.failureClasses ?? [],
    ])
  )
  const summary = await runLifecycleEval({ root: ROOT, suite: "core", output, echo: false })

  assert.equal(summary.passed, true, JSON.stringify(summary.counts))
  assert.equal(summary.outcome, "passed")
  assert.equal(summary.executed, 13)
  assert.equal(summary.applicable, 13)
  assert.equal(summary.suite, "core")
  assert.equal(summary.counts.fail, 0)
  assert.equal(summary.counts.unproven, 0)
  assert.ok(
    summary.counts.pass >= 13,
    `expected at least 13 core passes, got ${summary.counts.pass}`
  )

  for (const result of summary.results) {
    assert.equal(result.validity.status, "pass", result.caseId)
    assert.equal(result.validity.passAt1, true, `${result.caseId} passAt1`)
    assert.equal(result.validity.outputEquivalent, true, `${result.caseId} output equivalence`)
    assert.deepEqual(
      result.metrics.failureClasses,
      expectedFailureClasses.get(result.caseId),
      result.caseId
    )
    assert.ok(result.metrics.wallTimeMs >= 0)
    assert.ok(result.metrics.modelTimeMs >= 0)
    assert.ok(result.metrics.toolUnionTimeMs >= 0)
    assert.ok(
      result.metrics.rssBytes.processLifetimePeak >= result.metrics.rssBytes.before,
      `${result.caseId} process-lifetime RSS is never below the case-local before value`
    )
    assert.equal(
      Object.hasOwn(result.metrics.rssBytes, "peak"),
      false,
      `${result.caseId} must not imply a per-case RSS peak`
    )
    assert.ok(result.metrics.storageBytes >= 0)
    assert.ok(result.trace.length > 0, `${result.caseId} trace is empty`)

    const directory = path.join(output, result.host, result.caseId)
    assert.ok(fs.existsSync(path.join(directory, "trace.jsonl")))
    assert.ok(fs.existsSync(path.join(directory, "metrics.json")))
    assert.ok(fs.existsSync(path.join(directory, "validity.json")))
    const metrics = readJson(path.join(directory, "metrics.json"))
    assert.equal(metrics.schemaVersion, 1)
    assert.equal(metrics.caseId, result.caseId)
    const validity = readJson(path.join(directory, "validity.json"))
    assert.equal(validity.status, "pass")
    const traceLines = fs
      .readFileSync(path.join(directory, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.ok(traceLines.length > 0)
    for (const [index, line] of traceLines.entries()) {
      assert.equal(line.schemaVersion, 1)
      assert.equal(line.seq, index + 1)
    }
  }
  assert.ok(fs.existsSync(path.join(output, "summary.json")))
  assert.equal(readJson(path.join(output, "summary.json")).passed, true)
})

test("runner is offline: it never imports a provider cache harness or spawns npm", async () => {
  const source = fs.readFileSync(RUNNER, "utf8")
  assert.doesNotMatch(source, /cache-probe/)
  assert.doesNotMatch(source, /npm cache add/)
  assert.doesNotMatch(source, /spawnSync?\(\s*["']npm["']/)
  assert.doesNotMatch(source, /https?:\/\//)
  const { loadLifecycleCases } = await lifecycle()
  const cacheCase = loadLifecycleCases({ root: ROOT }).cases.find(
    (entry) => entry.scenario === "cache-evidence"
  )
  assert.equal(cacheCase.fixture, "cache-evidence.json")
})

test("focused case selection runs only the requested sample", async (t) => {
  const output = makeOutput(t)
  const { runLifecycleEval } = await lifecycle()
  const summary = await runLifecycleEval({
    root: ROOT,
    suite: "core",
    caseIds: ["runner-output-overflow"],
    output,
    echo: false,
  })
  assert.equal(summary.results.length, 1)
  assert.equal(summary.results[0].caseId, "runner-output-overflow")
  assert.equal(summary.passed, true)
})

// --- suite activation -------------------------------------------------------

test("LSP suites follow their owning implementation", async (t) => {
  const output = makeOutput(t)
  const { runLifecycleEval, suiteImplementationStatus } = await lifecycle()
  const nav = suiteImplementationStatus({ root: ROOT, suite: "lsp-navigation" })
  const recovery = suiteImplementationStatus({ root: ROOT, suite: "lsp-recovery" })
  assert.equal(nav.available, true)
  assert.equal(nav.code, "AVAILABLE")
  assert.equal(recovery.available, true)
  assert.equal(recovery.code, "AVAILABLE")

  const summary = await runLifecycleEval({ root: ROOT, suite: "all", output, echo: false })
  assert.equal(summary.passed, true, "Task 10 activates the recovery suite")
  assert.equal(summary.counts.pass, 18, "13 core + 3 navigation + 2 recovery samples")
  assert.equal(summary.counts.unproven, 0)
  for (const result of summary.results.filter((entry) => entry.suite === "lsp-navigation")) {
    assert.equal(result.validity.status, "pass")
    assert.equal(result.validity.outputEquivalent, true)
  }
  for (const result of summary.results.filter((entry) => entry.suite === "lsp-recovery")) {
    assert.equal(result.validity.status, "pass")
    assert.equal(result.validity.outputEquivalent, true)
  }

  const navigationOnly = await runLifecycleEval({
    root: ROOT,
    suite: "lsp-navigation",
    output: path.join(output, "navigation"),
    echo: false,
  })
  assert.equal(navigationOnly.passed, true)
  assert.equal(navigationOnly.counts.pass, 3)
})

test("suite activation follows the owning implementation, not a version claim", async () => {
  const { suiteImplementationStatus } = await lifecycle()
  assert.equal(
    suiteImplementationStatus({
      root: ROOT,
      suite: "lsp-navigation",
      fileExists: () => true,
    }).available,
    true
  )
  assert.equal(
    suiteImplementationStatus({
      root: ROOT,
      suite: "lsp-recovery",
      fileExists: () => false,
    }).available,
    false
  )
  assert.equal(suiteImplementationStatus({ root: ROOT, suite: "bogus" }).available, false)
})

test("an unimplemented scenario is unproven and never counted as a pass", async (t) => {
  const output = makeOutput(t)
  const { runLifecycleEval } = await lifecycle()
  const summary = await runLifecycleEval({
    root: ROOT,
    suite: "core",
    output,
    echo: false,
    cases: [
      {
        id: "unimplemented-sample",
        suite: "core",
        hosts: ["core"],
        title: "Unimplemented sample",
        scenario: "does-not-exist",
        expect: { output: null, failureClasses: [] },
      },
    ],
  })
  assert.equal(summary.passed, false)
  assert.equal(summary.outcome, "unproven")
  assert.equal(summary.counts.unproven, 1)
  assert.equal(summary.results[0].validity.status, "unproven")
  assert.equal(summary.results[0].validity.passAt1, null)
  assert.match(summary.results[0].validity.reasons.join(" "), /SCENARIO_NOT_IMPLEMENTED/)
})

test("a host filter skips non-applicable cases without crediting them", async (t) => {
  const output = makeOutput(t)
  const { runLifecycleEval } = await lifecycle()
  const summary = await runLifecycleEval({
    root: ROOT,
    suite: "core",
    host: "pi",
    output,
    echo: false,
  })
  assert.equal(summary.counts.fail, 0)
  assert.equal(summary.counts.unproven, 0)
  assert.ok(summary.counts.skipped >= 4, "core-host cases are not applicable to pi")
  for (const result of summary.results.filter((entry) => entry.validity.status === "skipped")) {
    assert.equal(result.validity.passAt1, null)
  }
  assert.equal(summary.passed, true)
  assert.equal(summary.outcome, "passed")
  assert.ok(summary.executed > 0)
  assert.ok(summary.applicable > 0)
})

test("unknown suites and case ids fail before running any scenario", async (t) => {
  const output = makeOutput(t)
  const invalidSuite = runCli(["--suite", "bogus", "--output", output])
  assert.equal(invalidSuite.status, 2)
  assert.match(`${invalidSuite.stdout}${invalidSuite.stderr}`, /suite/i)

  const invalidCase = runCli(["--case", "no-such-case", "--output", output])
  assert.equal(invalidCase.status, 2)
  assert.match(`${invalidCase.stdout}${invalidCase.stderr}`, /no-such-case/)

  const outOfSuite = runCli(["--case", "lsp-navigation-definition", "--output", output])
  assert.equal(outOfSuite.status, 2, "an out-of-suite case must be rejected")
  assert.match(`${outOfSuite.stdout}${outOfSuite.stderr}`, /suite/i)

  const oppositeSuite = runCli([
    "--suite",
    "core",
    "--case",
    "lsp-navigation-diagnostics",
    "--output",
    output,
  ])
  assert.equal(oppositeSuite.status, 2)
  assert.match(`${oppositeSuite.stdout}${oppositeSuite.stderr}`, /suite/i)
})

test("an empty selection is rejected instead of reporting success", async (t) => {
  const output = makeOutput(t)
  const { runLifecycleEval } = await lifecycle()
  await assert.rejects(
    runLifecycleEval({
      root: ROOT,
      suite: "lsp-recovery",
      output,
      echo: false,
      cases: [
        {
          id: "core-only-sample",
          suite: "core",
          hosts: ["core"],
          title: "Core-only sample",
          scenario: "watch-projection",
          expect: { output: null, failureClasses: [] },
        },
      ],
    }),
    /no lifecycle cases selected/i
  )
})

test("an all-skipped selection is explicitly not proven", async (t) => {
  const output = makeOutput(t)
  const skipped = runCli(["--suite", "core", "--host", "dsh", "--output", output])
  assert.equal(skipped.status, 1, "zero executed samples must not exit successfully")
  const summary = readJson(path.join(output, "summary.json"))
  assert.equal(summary.passed, false)
  assert.equal(summary.outcome, "not-proven")
  assert.equal(summary.executed, 0)
  assert.equal(summary.applicable, 0)
  assert.equal(summary.counts.pass, 0)
  assert.ok(summary.counts.skipped > 0)
})

test("host filtering cannot hide an unavailable selected suite", async (t) => {
  const output = makeOutput(t)
  const filtered = runCli(["--suite", "lsp-recovery", "--host", "pi", "--output", output])
  assert.equal(filtered.status, 1)
  const summary = readJson(path.join(output, "summary.json"))
  assert.equal(summary.passed, false)
  assert.equal(summary.outcome, "not-proven")
  assert.equal(summary.counts.unproven, 0)
  assert.equal(summary.counts.skipped, 2)
  assert.equal(summary.executed, 0)
  for (const result of summary.results) {
    assert.equal(result.validity.status, "skipped")
  }

  const navigation = runCli([
    "--suite",
    "lsp-navigation",
    "--host",
    "pi",
    "--output",
    path.join(output, "navigation"),
  ])
  assert.equal(navigation.status, 1, "an available suite with no applicable host is not proven")
  const navigationSummary = readJson(path.join(output, "navigation", "summary.json"))
  assert.equal(navigationSummary.outcome, "not-proven")
  assert.equal(navigationSummary.counts.skipped, 3)
  assert.equal(navigationSummary.executed, 0)
})

test("the CLI defaults to the core suite and exits non-zero only when a run is not proven", async (t) => {
  const output = makeOutput(t)
  const core = runCli(["--output", output])
  assert.equal(core.status, 0, core.stderr)
  assert.equal(readJson(path.join(output, "summary.json")).suite, "core")

  const all = runCli(["--suite", "all", "--output", path.join(output, "all")])
  assert.equal(all.status, 0, "Task 10 makes the complete lifecycle suite proven")
  assert.equal(readJson(path.join(output, "all", "summary.json")).outcome, "passed")
})

// --- cache evidence gate ----------------------------------------------------

function cacheEvidence() {
  return readJson(path.join(ROOT, "evals", "lifecycle", "fixtures", "cache-evidence.json"))
}

test("cache evidence gate fixes model version, token equivalence, interleaving, cache IO, and latency/cost", async () => {
  const { evaluateCacheEvidence } = await lifecycle()
  const evidence = cacheEvidence()
  const result = evaluateCacheEvidence(evidence, {
    expectedModel: { id: "fixture-cache-model", version: "2026-01-01" },
  })
  assert.equal(result.valid, true, result.failures.join("\n"))
  assert.equal(result.claimsImprovement, false, "validating evidence is not a measured gain claim")
  assert.ok(result.metrics.arms.A.medianTtftMs > 0)
  assert.ok(result.metrics.arms.B.medianTotalLatencyMs > 0)
  assert.ok(result.metrics.arms.B.medianCostUsd > 0)

  const tokenizerEvidence = cacheEvidence()
  tokenizerEvidence.tokenEquivalence = {
    verified: true,
    method: "tokenizer",
    tokenizer: "fixture-tokenizer",
    calibration: null,
  }
  const tokenizer = evaluateCacheEvidence(tokenizerEvidence, {
    expectedModel: { id: "fixture-cache-model", version: "2026-01-01" },
  })
  assert.equal(tokenizer.valid, true, tokenizer.failures.join("\n"))
})

test("cache evidence gate fails closed on every unproven field", async () => {
  const { evaluateCacheEvidence } = await lifecycle()
  const expectedModel = { id: "fixture-cache-model", version: "2026-01-01" }
  const mutations = [
    ["model version", (e) => (e.model.version = "2026-02-01"), /model version/i],
    ["model id", (e) => (e.model.id = "other"), /model id/i],
    ["token equivalence", (e) => (e.tokenEquivalence.verified = false), /token equivalence/i],
    [
      "contradictory calibration",
      (e) => (e.tokenEquivalence.calibration.equalInputTokens = false),
      /calibration|equal/i,
    ],
    [
      "unsupported method-only provenance",
      (e) => {
        e.tokenEquivalence = { verified: true, method: "trust-me", calibration: null }
      },
      /method|token equivalence/i,
    ],
    [
      "mismatched compared stream",
      (e) => (e.tokenEquivalence.calibration.arms.B = 900),
      /compared|calibration|arm/i,
    ],
    [
      "measured input token stream mismatch",
      (e) => {
        for (const run of e.arms.B.runs) {
          run.tokens.input += 1
          run.tokens.total += 1
        }
      },
      /measured|compared|input token|equivalen/i,
    ],
    [
      "unpaired measured runs",
      (e) => {
        e.arms.C.runs.pop()
      },
      /pair|measured|runs/i,
    ],
    [
      "missing compared stream",
      (e) => delete e.tokenEquivalence.calibration.arms.C,
      /compared|calibration|arm/i,
    ],
    ["interleaving missing", (e) => (e.interleaving.blocks = [["A", "B", "C"]]), /interleav/i],
    [
      "interleaving duplicate arm",
      (e) => (e.interleaving.blocks[1] = ["A", "B", "B"]),
      /interleav/i,
    ],
    ["interleaving missing arm", (e) => (e.interleaving.blocks[1] = ["A", "B"]), /interleav/i],
    ["no cache reads", (e) => (e.arms.B.runs[0].cacheReadTokens = 0), /cache read/i],
    ["no cache writes", (e) => (e.arms.A.runs[0].cacheWriteTokens = 0), /cache write/i],
    ["missing ttft", (e) => delete e.arms.B.runs[0].ttftMs, /ttft/i],
    ["missing total latency", (e) => delete e.arms.B.runs[0].totalLatencyMs, /total latency/i],
    ["missing cost", (e) => delete e.arms.B.runs[0].costUsd, /cost/i],
  ]
  for (const [label, mutate, pattern] of mutations) {
    const evidence = cacheEvidence()
    mutate(evidence)
    const result = evaluateCacheEvidence(evidence, { expectedModel })
    assert.equal(result.valid, false, label)
    assert.match(result.failures.join("\n"), pattern, label)
    assert.equal(result.claimsImprovement, false, label)
  }
})

test("skipped and unproven metrics use the process-lifetime RSS high-water mark", async (t) => {
  const { runLifecycleEval } = await lifecycle()
  const originalResourceUsage = process.resourceUsage
  const fakeMaxRssKb = 4_000_000
  process.resourceUsage = () => ({ maxRSS: fakeMaxRssKb })
  const expectedPeak = fakeMaxRssKb * 1024
  try {
    const skipped = await runLifecycleEval({
      root: ROOT,
      suite: "core",
      host: "dsh",
      output: makeOutput(t),
      echo: false,
    })
    assert.equal(skipped.outcome, "not-proven")
    assert.equal(skipped.results.length, 13)
    for (const result of skipped.results) {
      assert.equal(result.validity.status, "skipped", result.caseId)
      assert.equal(
        result.metrics.rssBytes.processLifetimePeak,
        expectedPeak,
        `${result.caseId} skipped metrics must expose the process high-water mark`
      )
      assert.ok(result.metrics.rssBytes.before >= 0)
      assert.ok(result.metrics.rssBytes.after >= 0)
      assert.equal(Object.hasOwn(result.metrics.rssBytes, "peak"), false)
    }

    const unproven = await runLifecycleEval({
      root: ROOT,
      suite: "lsp-recovery",
      host: "core",
      output: makeOutput(t),
      echo: false,
      implementation: {
        "lsp-recovery": {
          available: false,
          code: "OWNING_IMPLEMENTATION_MISSING",
          missing: ["forced-missing-implementation"],
        },
      },
    })
    assert.equal(unproven.outcome, "unproven")
    assert.equal(unproven.results.length, 2)
    for (const result of unproven.results) {
      assert.equal(result.validity.status, "unproven", result.caseId)
      assert.equal(
        result.metrics.rssBytes.processLifetimePeak,
        expectedPeak,
        `${result.caseId} unproven metrics must expose the process high-water mark`
      )
    }
  } finally {
    process.resourceUsage = originalResourceUsage
  }
})

// --- npm script wiring ------------------------------------------------------

test("test:eval defaults to the offline core lifecycle runner", () => {
  const rootPackage = readJson(path.join(ROOT, "package.json"))
  assert.equal(rootPackage.scripts["test:eval"], "node evals/lifecycle/runner.js")
})
