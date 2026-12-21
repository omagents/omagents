#!/usr/bin/env node
/**
 * Offline lifecycle evaluation runner.
 *
 * It executes versioned lifecycle samples against the real host-neutral Core
 * Board, the real Pi Board adapter, and the real bounded child runner with a
 * deterministic supervisor stand-in. Every sample writes a trace, metrics, and
 * a validity verdict. Nothing here calls a model, downloads a package, starts a
 * provider cache experiment, or touches the network.
 *
 * Truthfulness rules:
 * - a suite whose owning implementation is absent is `unproven`, never `pass`;
 * - an unknown/unimplemented scenario is `unproven`, never `pass`;
 * - a host filter can skip a sample, but a skip is never counted as a pass;
 * - recorded cache evidence is validated as evidence, and validation never
 *   claims a measured improvement.
 */

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import * as core from "../../packages/core/src/index.js"
import { canonicalJson } from "../../packages/core/src/job-board/event-payload.js"
import { createPiBoard } from "../../packages/pi/src/board.js"
import { createChildRunner } from "../../packages/pi/src/runner.js"
import { createFakeArtifacts } from "./fixtures/fake-artifacts.js"
import { createFakeSecureMutationOperations } from "../../packages/core/test/fixtures/lsp/fake-mutation.js"
import { createFakeSupervisor } from "./fixtures/fake-supervisor.js"
import { OK_RECORDS, OK_TOKENS, jsonl } from "./fixtures/pi-records.js"

export const LIFECYCLE_EVAL_SCHEMA_VERSION = 1
export const LIFECYCLE_SUITES = Object.freeze(["core", "lsp-navigation", "lsp-recovery", "all"])
export const LIFECYCLE_CASE_SUITES = Object.freeze(["core", "lsp-navigation", "lsp-recovery"])
export const LIFECYCLE_HOSTS = Object.freeze(["core", "pi", "opencode-v2", "dsh", "codex"])

const DEFAULT_SUITE = "core"
const TOKEN_EQUIVALENCE_METHODS = Object.freeze(["tokenizer", "calibration-request"])
const OWNING_IMPLEMENTATION = Object.freeze({
  core: Object.freeze([]),
  "lsp-navigation": Object.freeze([
    "packages/core/src/lsp/engine.js",
    "packages/core/src/lsp/documents.js",
    "packages/core/schemas/lsp-request-v1.json",
    "packages/core/schemas/lsp-result-v1.json",
  ]),
  "lsp-recovery": Object.freeze([
    "packages/core/src/lsp/transactions.js",
    "packages/core/src/lsp/edits.js",
    "packages/core/schemas/lsp-transaction-v1.json",
  ]),
})

const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)))

export class LifecycleUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = "LifecycleUsageError"
    this.exitCode = 2
  }
}

// ---------------------------------------------------------------------------
// Minimal JSON-Schema subset validator (draft 2020-12 keywords we author)
// ---------------------------------------------------------------------------

function typeMatches(value, type) {
  if (type === "null") return value === null
  if (type === "array") return Array.isArray(value)
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value)
  if (type === "integer") return Number.isInteger(value)
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  if (type === "string") return typeof value === "string"
  if (type === "boolean") return typeof value === "boolean"
  throw new Error(`Unsupported schema type ${type}`)
}

function resolveRef(ref, rootSchema, location) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`${location}: unsupported $ref ${String(ref)}`)
  }
  let node = rootSchema
  for (const part of ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~")
    node = node?.[key]
    if (node === undefined) throw new Error(`${location}: unresolved $ref ${ref}`)
  }
  return node
}

function validateNode(value, node, rootSchema, location) {
  if (node === undefined || node === true) return
  if (node === false) throw new Error(`${location}: value is not allowed`)
  if (node.$ref !== undefined) {
    validateNode(value, resolveRef(node.$ref, rootSchema, location), rootSchema, location)
    return
  }
  if (node.const !== undefined && value !== node.const) {
    throw new Error(`${location}: must equal ${JSON.stringify(node.const)}`)
  }
  if (Array.isArray(node.enum) && !node.enum.some((entry) => canonicalEqual(entry, value))) {
    throw new Error(`${location}: must be one of ${JSON.stringify(node.enum)}`)
  }
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (!types.some((type) => typeMatches(value, type))) {
      throw new Error(`${location}: must be of type ${types.join(" or ")}`)
    }
  }
  if (typeof value === "string") {
    if (Number.isInteger(node.minLength) && value.length < node.minLength) {
      throw new Error(`${location}: must be at least ${node.minLength} characters`)
    }
    if (Number.isInteger(node.maxLength) && value.length > node.maxLength) {
      throw new Error(`${location}: must be at most ${node.maxLength} characters`)
    }
    if (node.pattern !== undefined && !new RegExp(node.pattern).test(value)) {
      throw new Error(`${location}: must match ${node.pattern}`)
    }
  }
  if (typeof value === "number") {
    if (typeof node.minimum === "number" && value < node.minimum) {
      throw new Error(`${location}: must be >= ${node.minimum}`)
    }
    if (typeof node.maximum === "number" && value > node.maximum) {
      throw new Error(`${location}: must be <= ${node.maximum}`)
    }
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(node.minItems) && value.length < node.minItems) {
      throw new Error(`${location}: must contain at least ${node.minItems} items`)
    }
    if (Number.isInteger(node.maxItems) && value.length > node.maxItems) {
      throw new Error(`${location}: must contain at most ${node.maxItems} items`)
    }
    if (node.uniqueItems === true) {
      const seen = new Set()
      for (const entry of value) {
        const key = canonicalJson(entry)
        if (seen.has(key)) throw new Error(`${location}: items must be unique`)
        seen.add(key)
      }
    }
    if (node.items !== undefined) {
      for (const [index, entry] of value.entries()) {
        validateNode(entry, node.items, rootSchema, `${location}[${index}]`)
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const required of node.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        throw new Error(`${location}: missing required property ${required}`)
      }
    }
    const properties = node.properties ?? {}
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        validateNode(entry, properties[key], rootSchema, `${location}.${key}`)
      } else if (node.additionalProperties === false) {
        throw new Error(`${location}: unsupported property ${key}`)
      } else if (node.additionalProperties !== undefined) {
        validateNode(entry, node.additionalProperties, rootSchema, `${location}.${key}`)
      }
    }
  }
}

export function validateAgainstSchema(value, schema, { location = "$", rootSchema = schema } = {}) {
  validateNode(value, schema, rootSchema, location)
  return value
}

function canonicalEqual(left, right) {
  return canonicalJson(left) === canonicalJson(right)
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

// ---------------------------------------------------------------------------
// Corpus, suites, and selection
// ---------------------------------------------------------------------------

export function loadLifecycleCases({
  root = ROOT,
  casesPath = path.join(root, "evals", "lifecycle", "cases.json"),
  schemaPath = path.join(root, "evals", "lifecycle", "schema.json"),
  cases,
} = {}) {
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"))
  const corpus =
    cases === undefined
      ? JSON.parse(fs.readFileSync(casesPath, "utf8"))
      : { schemaVersion: LIFECYCLE_EVAL_SCHEMA_VERSION, cases }
  validateAgainstSchema(corpus, schema)
  const ids = new Set()
  for (const entry of corpus.cases) {
    if (ids.has(entry.id)) throw new Error(`duplicate lifecycle case id: ${entry.id}`)
    ids.add(entry.id)
    if (!LIFECYCLE_CASE_SUITES.includes(entry.suite)) {
      throw new Error(`${entry.id}: suite must be one of ${LIFECYCLE_CASE_SUITES.join(", ")}`)
    }
  }
  return {
    schemaVersion: corpus.schemaVersion,
    cases: corpus.cases,
    schema,
    fingerprints: {
      casesSha256:
        cases === undefined
          ? sha256(fs.readFileSync(casesPath))
          : sha256(canonicalJson(corpus.cases)),
      schemaSha256: sha256(fs.readFileSync(schemaPath)),
    },
  }
}

export function suiteImplementationStatus({
  root = ROOT,
  suite,
  fileExists = (relativePath) => fs.existsSync(path.join(root, relativePath)),
} = {}) {
  if (!LIFECYCLE_CASE_SUITES.includes(suite)) {
    return {
      suite,
      available: false,
      code: "UNKNOWN_SUITE",
      missing: [],
    }
  }
  const required = OWNING_IMPLEMENTATION[suite] ?? []
  const missing = required.filter((relativePath) => !fileExists(relativePath))
  if (suite === "core") {
    return { suite, available: true, code: "AVAILABLE", missing: [] }
  }
  return {
    suite,
    available: missing.length === 0,
    code: missing.length === 0 ? "AVAILABLE" : "OWNING_IMPLEMENTATION_MISSING",
    missing,
  }
}

export function resolveSuiteSelection({
  suite = DEFAULT_SUITE,
  caseIds = [],
  cases,
  implementation,
}) {
  if (!LIFECYCLE_SUITES.includes(suite)) {
    throw new LifecycleUsageError(
      `--suite must be one of ${LIFECYCLE_SUITES.join(", ")}; received ${JSON.stringify(suite)}`
    )
  }
  const suites = suite === "all" ? LIFECYCLE_CASE_SUITES : [suite]
  const byId = new Map(cases.map((entry) => [entry.id, entry]))
  for (const caseId of caseIds) {
    const entry = byId.get(caseId)
    if (entry === undefined) {
      throw new LifecycleUsageError(`Unknown lifecycle case id: ${caseId}`)
    }
    if (!suites.includes(entry.suite)) {
      throw new LifecycleUsageError(
        `Lifecycle case ${caseId} belongs to suite ${entry.suite}, which is not selected by --suite ${suite}`
      )
    }
  }
  const statuses = new Map(
    suites.map((name) => [
      name,
      implementation?.[name] ??
        suiteImplementationStatus({ root: implementation?.root, suite: name }),
    ])
  )
  const selected = []
  for (const entry of cases) {
    if (!suites.includes(entry.suite)) continue
    if (caseIds.length > 0 && !caseIds.includes(entry.id)) continue
    selected.push({ entry, implementation: statuses.get(entry.suite) })
  }
  if (selected.length === 0) {
    throw new LifecycleUsageError(`No lifecycle cases selected for suite ${suite}`)
  }
  return { suites, statuses, selected }
}

// ---------------------------------------------------------------------------
// Cache evidence gate (recorded provider evidence only; no provider call)
// ---------------------------------------------------------------------------

function median(values) {
  const numbers = values.filter((value) => typeof value === "number" && Number.isFinite(value))
  if (numbers.length === 0) return undefined
  const sorted = [...numbers].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value)
}

/**
 * Validate one recorded cache experiment before any result is treated as
 * evidence. It fixes the model identity, requires verified token equivalence,
 * requires an interleaved control order, requires real cache read and write
 * counters on every measured run, and requires TTFT, total latency, and cost.
 * A valid record still does not claim a measured improvement: `passed` belongs
 * to the provider harness, not to evidence validation.
 */
export function evaluateCacheEvidence(evidence, { expectedModel, minimumRunsPerArm = 5 } = {}) {
  const failures = []
  const metrics = { arms: {} }
  const reject = (message) => failures.push(message)

  if (!isObject(evidence)) {
    return {
      valid: false,
      claimsImprovement: false,
      failures: ["cache evidence must be an object"],
      metrics,
    }
  }

  if (
    !isObject(expectedModel) ||
    typeof expectedModel.id !== "string" ||
    typeof expectedModel.version !== "string"
  ) {
    reject("expected model id and version must be pinned before validating cache evidence")
  }
  if (isObject(expectedModel)) {
    if (!isObject(evidence.model) || typeof evidence.model.id !== "string") {
      reject("cache evidence must record the model id")
    } else if (evidence.model.id !== expectedModel.id) {
      reject(
        `cache evidence model id ${JSON.stringify(evidence.model.id)} does not match pinned ${JSON.stringify(expectedModel.id)}`
      )
    }
    if (!isObject(evidence.model) || typeof evidence.model.version !== "string") {
      reject("cache evidence must record the model version")
    } else if (evidence.model.version !== expectedModel.version) {
      reject(
        `cache evidence model version ${JSON.stringify(evidence.model.version)} does not match pinned ${JSON.stringify(expectedModel.version)}`
      )
    }
  }

  const arms = isObject(evidence.arms) ? Object.keys(evidence.arms) : []
  if (arms.length < 2) reject("cache evidence must contain at least two arms")
  const armSet = new Set(arms)

  const equivalence = evidence.tokenEquivalence
  if (!isObject(equivalence) || equivalence.verified !== true) {
    reject("token equivalence must be verified")
  } else {
    const method = equivalence.method
    const calibration = equivalence.calibration
    if (!TOKEN_EQUIVALENCE_METHODS.includes(method)) {
      reject(
        `token equivalence method must be one of ${TOKEN_EQUIVALENCE_METHODS.join(", ")}; received ${JSON.stringify(method)}`
      )
    } else if (method === "tokenizer") {
      if (typeof equivalence.tokenizer !== "string" || equivalence.tokenizer.trim().length === 0) {
        reject("tokenizer token equivalence requires a tokenizer identity")
      }
      if (calibration !== undefined && calibration !== null) {
        reject("a tokenizer equivalence must not also carry contradictory calibration evidence")
      }
    } else if (!isObject(calibration)) {
      reject("calibration-request token equivalence requires calibration evidence")
    } else {
      if (calibration.equalInputTokens !== true) {
        reject("calibration evidence must prove equalInputTokens: true")
      }
      if (!Number.isInteger(calibration.inputTokens) || calibration.inputTokens <= 0) {
        reject("calibration inputTokens must be a positive integer")
      }
      if (!isObject(calibration.arms)) {
        reject("calibration arms must record every compared arm")
      } else {
        const compared = Object.keys(calibration.arms)
        const missing = arms.filter((arm) => !compared.includes(arm))
        const extra = compared.filter((arm) => !armSet.has(arm))
        if (missing.length > 0 || extra.length > 0) {
          reject("calibration compared arms must match the measured arms exactly")
        }
        for (const [arm, tokens] of Object.entries(calibration.arms)) {
          if (!Number.isInteger(tokens) || tokens <= 0) {
            reject(`calibration compared token stream for arm ${arm} must be a positive integer`)
          } else if (tokens !== calibration.inputTokens) {
            reject(
              `calibration compared token stream for arm ${arm} differs from the calibrated count`
            )
          }
        }
      }
    }
  }

  const blocks = evidence.interleaving?.blocks
  if (!Array.isArray(blocks) || blocks.length < 2) {
    reject("interleaving must contain at least two control blocks")
  } else {
    for (const [index, block] of blocks.entries()) {
      if (!Array.isArray(block) || block.length !== arms.length) {
        reject(`interleaving block ${index + 1} must contain every arm exactly once`)
        continue
      }
      const seen = new Set()
      for (const arm of block) {
        if (!armSet.has(arm) || seen.has(arm)) {
          reject(`interleaving block ${index + 1} must contain every arm exactly once`)
        }
        seen.add(arm)
      }
      if (index > 0 && canonicalEqual(block, blocks[index - 1])) {
        reject(`interleaving blocks ${index} and ${index + 1} must not be identical`)
      }
    }
  }

  const comparison = evidence.comparison
  const baseline = comparison?.baseline
  if (!armSet.has(baseline)) {
    reject("cache evidence must name an existing baseline arm")
  }
  const candidates = Array.isArray(comparison?.candidates) ? comparison.candidates : []
  if (candidates.length === 0) {
    reject("cache evidence must name at least one candidate arm")
  }
  for (const candidate of candidates) {
    if (!armSet.has(candidate) || candidate === baseline) {
      reject(`cache evidence candidate ${JSON.stringify(candidate)} must be a non-baseline arm`)
    }
  }

  // Token equivalence is proven against the measured runs, not only against a
  // calibration map. Runs pair by declared sequence and ordinal; every arm must
  // expose the same sequences/counts, and each paired run must carry the same
  // input token count. Otherwise the recording contradicts its own evidence.
  const measuredBySequence = new Map()
  const sequenceOrder = []
  let pairingComplete = true
  for (const arm of arms) {
    const runs = evidence.arms[arm]?.runs
    if (!Array.isArray(runs) || runs.length === 0) {
      pairingComplete = false
      continue
    }
    const groups = new Map()
    for (const [index, run] of runs.entries()) {
      if (!isObject(run) || typeof run.sequence !== "string" || run.sequence.trim() === "") {
        reject(`arm ${arm} run ${index + 1} must declare a sequence for token-equivalence pairing`)
        pairingComplete = false
        continue
      }
      if (!groups.has(run.sequence)) groups.set(run.sequence, [])
      groups.get(run.sequence).push({ index, run })
    }
    measuredBySequence.set(arm, groups)
    for (const sequence of groups.keys()) {
      if (!sequenceOrder.includes(sequence)) sequenceOrder.push(sequence)
    }
  }
  if (pairingComplete) {
    for (const arm of arms) {
      const groups = measuredBySequence.get(arm)
      if (groups === undefined) continue
      for (const sequence of sequenceOrder) {
        if (!groups.has(sequence)) {
          reject(`measured runs are not paired: arm ${arm} has no "${sequence}" run`)
        }
      }
    }
    if (sequenceOrder.length === 0) {
      reject("measured runs must declare at least one sequence for token-equivalence pairing")
    }
    for (const sequence of sequenceOrder) {
      const counts = arms.map((arm) => measuredBySequence.get(arm)?.get(sequence)?.length ?? 0)
      if (new Set(counts).size !== 1) {
        reject(
          `measured runs are not paired by sequence "${sequence}" (${arms
            .map((arm, index) => `${arm}:${counts[index]}`)
            .join(", ")})`
        )
        continue
      }
      const pairedCount = counts[0] ?? 0
      for (let ordinal = 0; ordinal < pairedCount; ordinal += 1) {
        const streams = []
        let complete = true
        for (const arm of arms) {
          const input = measuredBySequence.get(arm)?.get(sequence)?.[ordinal]?.run?.tokens?.input
          if (!isFiniteNumber(input)) {
            complete = false
            break
          }
          streams.push({ arm, input })
        }
        if (!complete) continue
        const first = streams[0].input
        if (streams.some((stream) => stream.input !== first)) {
          reject(
            `measured input tokens differ across compared arms for sequence "${sequence}" run ${ordinal + 1}`
          )
        }
      }
    }
  }

  for (const arm of arms) {
    const runs = evidence.arms[arm]?.runs
    if (!Array.isArray(runs) || runs.length < minimumRunsPerArm) {
      reject(`arm ${arm} must record at least ${minimumRunsPerArm} run(s)`)
      continue
    }
    const ttfts = []
    const latencies = []
    const costs = []
    for (const [index, run] of runs.entries()) {
      const label = `arm ${arm} run ${index + 1}`
      if (!isObject(run)) {
        reject(`${label} must be an object`)
        continue
      }
      if (!isFiniteNumber(run.cacheWriteTokens) || run.cacheWriteTokens <= 0) {
        reject("cache write tokens must be positive real evidence")
      }
      // The baseline may legitimately have no cache reads; a candidate arm that
      // claims a cache benefit must prove reads on every measured run.
      if (arm !== baseline && (!isFiniteNumber(run.cacheReadTokens) || run.cacheReadTokens <= 0)) {
        reject("cache read tokens must be positive real evidence")
      }
      if (!isFiniteNumber(run.ttftMs) || run.ttftMs < 0) reject(`${label}: TTFT must be recorded`)
      else ttfts.push(run.ttftMs)
      if (!isFiniteNumber(run.totalLatencyMs) || run.totalLatencyMs < 0) {
        reject(`${label}: total latency must be recorded`)
      } else latencies.push(run.totalLatencyMs)
      if (!isFiniteNumber(run.costUsd) || run.costUsd < 0) reject(`${label}: cost must be recorded`)
      else costs.push(run.costUsd)
      if (
        !isObject(run.tokens) ||
        !isFiniteNumber(run.tokens.input) ||
        !isFiniteNumber(run.tokens.output)
      ) {
        reject(`${label}: input and output tokens must be recorded`)
      }
    }
    metrics.arms[arm] = {
      runs: runs.length,
      medianTtftMs: median(ttfts),
      medianTotalLatencyMs: median(latencies),
      medianCostUsd: median(costs),
    }
  }

  return {
    valid: failures.length === 0,
    claimsImprovement: false,
    failures,
    metrics: {
      model: isObject(evidence.model)
        ? { id: evidence.model.id, version: evidence.model.version }
        : null,
      arms: metrics.arms,
    },
  }
}

// ---------------------------------------------------------------------------
// Lifecycle scenarios
// ---------------------------------------------------------------------------

function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      let satisfied = false
      try {
        satisfied = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (satisfied) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error("timed out waiting for the offline lifecycle fixture"))
        return
      }
      setTimeout(check, 5)
    }
    check()
  })
}

function createFakeRunner() {
  const started = []
  return {
    started,
    get last() {
      return started[started.length - 1]
    },
    start(options) {
      const entry = {
        options,
        cancelled: 0,
        exited: false,
        emitExit(event) {
          if (entry.exited) throw new Error("onExit called twice")
          entry.exited = true
          options.onExit(event)
        },
        cancel() {
          entry.cancelled += 1
        },
      }
      started.push(entry)
      return { cancel: () => entry.cancel() }
    },
  }
}

function startRunnerHandle({ supervisor, artifacts, limits, drainTimeoutMs = 200 } = {}) {
  const exits = []
  const reapings = []
  const events = []
  const runner = createChildRunner({
    supervisor,
    env: {},
    execPath: "/usr/bin/node",
    scriptPath: "/tmp/pi.js",
    drainTimeoutMs,
    taskTimeoutMs: 0,
    limits,
    timers: globalThis,
  })
  const handle = runner.start({
    jobId: "eval-job",
    hostAttemptId: "eval-attempt",
    description: "offline lifecycle evaluation",
    prompt: "do the lifecycle task",
    cwd: process.cwd(),
    artifacts,
    owner: artifacts
      ? {
          kind: "job",
          host: "pi",
          profileId: "eval-profile",
          parentSessionId: "eval-parent",
          jobId: "eval-job",
        }
      : undefined,
    onEvent: (event) => events.push(event),
    onExit: (event) => exits.push(event),
    onReaping: (reaping) => reapings.push(reaping),
  })
  return { runner, handle, exits, reapings, events, entry: supervisor.starts.at(-1) }
}

function directoryBytes(directory) {
  let total = 0
  let entries
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) total += directoryBytes(target)
    else if (entry.isFile()) {
      try {
        total += fs.statSync(target).size
      } catch {
        // A concurrently removed fixture file contributes no durable bytes.
      }
    }
  }
  return total
}

function lspWorkspace(ctx) {
  const workspace = path.join(ctx.workDir, "workspace")
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
  const source = path.join(workspace, "src", "a.ts")
  const target = path.join(workspace, "src", "b.ts")
  fs.writeFileSync(source, "export const answer: number = 42\n")
  fs.writeFileSync(target, "export const other: number = 7\n")
  ctx.trackStorage(workspace)
  return { workspace, source, target }
}

function writeLspControl(workspace, control) {
  const directory = path.join(workspace, ".control")
  fs.mkdirSync(directory, { recursive: true })
  const controlPath = path.join(directory, "control.json")
  const recordPath = path.join(directory, "record.jsonl")
  fs.writeFileSync(
    controlPath,
    `${JSON.stringify({ root: workspace, recordPath, ...control }, null, 2)}\n`
  )
  return { controlPath, recordPath }
}

function lspServer(workspace, control) {
  return {
    name: "fake",
    command: process.execPath,
    args: [
      path.join(ROOT, "evals", "lifecycle", "fixtures", "fake-lsp-server.mjs"),
      "--control",
      control.controlPath,
    ],
    documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.{ts,tsx}" }],
    env: {},
    kind: "user",
    version: "fixture",
  }
}

function lspEngine(workspace, control) {
  return core.createLspEngine({
    root: workspace,
    servers: [lspServer(workspace, control)],
    env: { base: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C" } },
    evidence: { trust: "trusted" },
    limits: {
      initializeTimeoutMs: 10000,
      requestTimeoutMs: 5000,
      pushTimeoutMs: 2000,
      idleMs: 0,
      shutdownGraceMs: 500,
      shutdownExitMs: 2000,
    },
  })
}

function lspInvocation(workspace) {
  return core.createInvocationContext({
    principal: {
      host: "core",
      profileId: "lifecycle-eval",
      sessionId: "lifecycle-eval-session",
      kind: "local",
    },
    scope: {
      host: "core",
      profileId: "lifecycle-eval",
      parentSessionId: "lifecycle-eval-session",
    },
    trustedRoot: workspace,
  })
}

function evalIdentity(stats) {
  return { dev: Number(stats.dev), ino: Number(stats.ino) }
}

function evalHash(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

const EVAL_MUTATION_CAPABILITIES = Object.freeze([
  "parent-handles",
  "no-follow-beneath",
  "source-identity",
  "conditional-create",
  "conditional-replace",
  "conditional-unlink",
  "no-overwrite-rename",
  "same-filesystem-staging",
  "fsync-evidence",
  "content-generation-cas",
])

function evalMutationEvidence(root) {
  return {
    secureMutation: {
      capabilities: [...EVAL_MUTATION_CAPABILITIES],
      operations: createFakeSecureMutationOperations(root),
    },
  }
}

function evalPrincipal() {
  return {
    host: "core",
    profileId: "lifecycle-eval",
    sessionId: "lifecycle-eval-session",
    kind: "local",
  }
}

async function evalArtifactFixture(ctx, name, { fsImpl } = {}) {
  const directory = path.join(ctx.workDir, name)
  fs.mkdirSync(directory, { recursive: true })
  ctx.trackStorage(directory)
  const ownership = await core.acquireProfileOwnership({
    lockDirectory: path.join(directory, "tenure"),
  })
  const mutationQueue = core.createProfileMutationQueue()
  const board = await core.JobBoard.open({
    store: new core.JsonJobStore({ filePath: path.join(directory, "board.json") }),
    profileId: "eval-profile",
    mutationQueue,
  })
  const artifacts = core.createArtifactStore({
    root: path.join(directory, "artifacts"),
    ownership,
    mutationQueue,
    ...(fsImpl === undefined ? {} : { fsImpl }),
  })
  return { directory, ownership, mutationQueue, board, artifacts }
}

async function closeEvalArtifactFixture(fixture) {
  await fixture.artifacts.close()
  await fixture.board.close()
  await fixture.ownership.close()
}

function evalJobOwner(jobId) {
  return {
    kind: "job",
    host: "core",
    profileId: "eval-profile",
    parentSessionId: "eval-parent",
    jobId,
  }
}

function evalObjectPath(fixture, ref) {
  return path.join(fixture.directory, "artifacts", "objects", ref.sha256)
}

function evalLspRecordCounts(control) {
  let records = []
  try {
    records = fs
      .readFileSync(control.recordPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    // A missing record file is zero observed events, never an assumed success.
  }
  return {
    startups: records.filter((entry) => entry.method === "startup").length,
    shutdowns: records.filter((entry) => entry.method === "shutdown").length,
  }
}

const SCENARIOS = {
  async "core-retention-queue"(ctx) {
    let releaseRename
    let markRenameStarted
    const renameStarted = new Promise((resolve) => {
      markRenameStarted = resolve
    })
    const renameGate = new Promise((resolve) => {
      releaseRename = resolve
    })
    let blockFirstMetadataRename = true
    const fsImpl = {
      ...fs.promises,
      async rename(from, to) {
        if (
          blockFirstMetadataRename &&
          to.endsWith(`${path.sep}artifacts${path.sep}artifacts.json`)
        ) {
          blockFirstMetadataRename = false
          markRenameStarted()
          await renameGate
        }
        return fs.promises.rename(from, to)
      },
    }
    const fixture = await evalArtifactFixture(ctx, "retention-queue", { fsImpl })
    try {
      const job = fixture.board.registerLaunch({
        host: "core",
        hostTaskId: "retention-child",
        parentSessionId: "eval-parent",
        agent: "explore",
        description: "Retention serialization evaluation",
      })
      fixture.board.markTerminal(job.id, { state: "completed" })
      fixture.board.markInjected([job.id])
      fixture.board.acknowledgeInjected("eval-parent")
      const writing = fixture.artifacts.writeArtifact(
        evalJobOwner(job.id),
        { jobId: job.id, artifactKind: "stdout" },
        { mediaType: "text/plain", bytes: "eval-queued-artifact" }
      )
      await renameStarted
      ctx.emit("retention.artifact-blocked", {
        queueShared: fixture.board.mutationQueue === fixture.artifacts.mutationQueue,
      })

      let pruneSettled = false
      const pruning = Promise.resolve(fixture.board.prune({ maxAcknowledged: 0 })).then(
        (removed) => {
          pruneSettled = true
          return removed
        }
      )
      await new Promise((resolve) => setImmediate(resolve))
      const pruneWaited = !pruneSettled
      const retainedBeforeRelease = fixture.board.get(job.id) !== undefined
      ctx.emit("retention.prune-waiting", { pruneWaited, retainedBeforeRelease })
      releaseRename()
      const [ref, removed] = await Promise.all([writing, pruning])
      await fixture.board.flush()
      const artifactMetadata = JSON.parse(
        fs.readFileSync(path.join(fixture.directory, "artifacts", "artifacts.json"), "utf8")
      )
      const output = {
        queueShared: fixture.board.mutationQueue === fixture.artifacts.mutationQueue,
        pruneWaited,
        retainedBeforeRelease,
        prunedAfterRelease: removed.length,
        artifactState: artifactMetadata.artifacts[ref.id].state,
      }
      ctx.emit("retention.serialized", output)
      return { output }
    } finally {
      releaseRename()
      await closeEvalArtifactFixture(fixture)
    }
  },

  async "core-artifact-gc-quiescence"(ctx) {
    const activeFixture = await evalArtifactFixture(ctx, "gc-active")
    let active
    let activeObjectPreserved
    let reservedAfterActive = false
    let collectedAfterQuiescent
    try {
      const job = activeFixture.board.registerLaunch({
        host: "core",
        hostTaskId: "gc-active-child",
        parentSessionId: "eval-parent",
        agent: "explore",
        description: "Active artifact GC evaluation",
      })
      const ref = await activeFixture.artifacts.writeArtifact(
        evalJobOwner(job.id),
        { jobId: job.id, artifactKind: "stdout" },
        { mediaType: "text/plain", bytes: "eval-active-artifact" }
      )
      await activeFixture.artifacts.abandonArtifact(ref.id, {
        confirmAbandonment: true,
        grant: core.createArtifactAbandonmentGrant({
          host: "core",
          profileId: "eval-profile",
          reason: "Lifecycle active-job GC gate",
        }),
      })
      const reservedWriter = activeFixture.artifacts.createArtifactWriter(
        evalJobOwner(job.id),
        { jobId: job.id, artifactKind: "stderr" },
        { mediaType: "text/plain" }
      )
      await reservedWriter.start()
      active = await activeFixture.artifacts.reconcileMaintenance({
        confirmQuiescent: true,
        board: activeFixture.board,
      })
      activeObjectPreserved = fs.existsSync(evalObjectPath(activeFixture, ref))
      const activeMetadata = JSON.parse(
        fs.readFileSync(path.join(activeFixture.directory, "artifacts", "artifacts.json"), "utf8")
      )
      reservedAfterActive =
        activeMetadata.artifacts[reservedWriter.artifactId]?.state === "reserved"
      ctx.emit("artifact-gc.active-blocked", {
        status: active.status,
        reason: active.reason,
        activeJobs: active.activeJobs,
        abortedReservations: active.abortedReservations,
        objectPreserved: activeObjectPreserved,
        reservedAfterActive,
      })
      await reservedWriter.abort()
      activeFixture.board.markTerminal(job.id, { state: "completed" })
      const quiescent = await activeFixture.artifacts.reconcileMaintenance({
        confirmQuiescent: true,
        board: activeFixture.board,
      })
      collectedAfterQuiescent = quiescent.collected
      ctx.emit("artifact-gc.quiescent-collected", { collected: collectedAfterQuiescent })
    } finally {
      await closeEvalArtifactFixture(activeFixture)
    }

    const nonOwnerFixture = await evalArtifactFixture(ctx, "gc-non-owner")
    let nonOwnerCode
    let nonOwnerObjectPreserved
    let contender
    try {
      const ref = await nonOwnerFixture.artifacts.writeArtifact(
        evalJobOwner("non-owner-job"),
        { jobId: "non-owner-job", artifactKind: "stdout" },
        { mediaType: "text/plain", bytes: "eval-non-owner-artifact" }
      )
      await nonOwnerFixture.artifacts.abandonArtifact(ref.id, {
        confirmAbandonment: true,
        grant: core.createArtifactAbandonmentGrant({
          host: "core",
          profileId: "eval-profile",
          reason: "Lifecycle non-owner GC gate",
        }),
      })
      await nonOwnerFixture.ownership.close()
      contender = core.createArtifactStore({
        root: path.join(nonOwnerFixture.directory, "artifacts"),
        ownership: {
          status: "not_owner",
          admissionOpen: false,
          assertOwned() {
            throw new core.ArtifactStoreError(core.ARTIFACT_CODES.UNSUPPORTED, "not owner")
          },
        },
        mutationQueue: nonOwnerFixture.mutationQueue,
      })
      const refused = await contender
        .reconcileMaintenance({ confirmQuiescent: true, board: nonOwnerFixture.board })
        .then(
          () => null,
          (error) => error
        )
      nonOwnerCode = refused?.code ?? null
      nonOwnerObjectPreserved = fs.existsSync(evalObjectPath(nonOwnerFixture, ref))
      ctx.emit("artifact-gc.non-owner-blocked", {
        code: nonOwnerCode,
        objectPreserved: nonOwnerObjectPreserved,
      })
    } finally {
      await contender?.close()
      await closeEvalArtifactFixture(nonOwnerFixture)
    }

    const tornDownFixture = await evalArtifactFixture(ctx, "gc-torn-down")
    let tornDownCode
    let tornDownObjectPreserved
    let releaseFlush
    const flushGate = new Promise((resolve) => {
      releaseFlush = resolve
    })
    try {
      const ref = await tornDownFixture.artifacts.writeArtifact(
        evalJobOwner("torn-down-job"),
        { jobId: "torn-down-job", artifactKind: "stdout" },
        { mediaType: "text/plain", bytes: "eval-torn-down-artifact" }
      )
      await tornDownFixture.artifacts.abandonArtifact(ref.id, {
        confirmAbandonment: true,
        grant: core.createArtifactAbandonmentGrant({
          host: "core",
          profileId: "eval-profile",
          reason: "Lifecycle torn-down GC gate",
        }),
      })
      let markFlushStarted
      const flushStarted = new Promise((resolve) => {
        markFlushStarted = resolve
      })
      tornDownFixture.board.flush = () => {
        markFlushStarted()
        return flushGate
      }
      const maintenance = tornDownFixture.artifacts.reconcileMaintenance({
        confirmQuiescent: true,
        board: tornDownFixture.board,
      })
      await flushStarted
      const closing = tornDownFixture.artifacts.close()
      releaseFlush()
      const refused = await maintenance.then(
        () => null,
        (error) => error
      )
      await closing
      tornDownCode = refused?.code ?? null
      tornDownObjectPreserved = fs.existsSync(evalObjectPath(tornDownFixture, ref))
      ctx.emit("artifact-gc.torn-down-blocked", {
        code: tornDownCode,
        objectPreserved: tornDownObjectPreserved,
      })
    } finally {
      releaseFlush()
      await closeEvalArtifactFixture(tornDownFixture)
    }

    return {
      output: {
        activeStatus: active.status,
        activeReason: active.reason,
        activeObjectPreserved,
        reservedAfterActive,
        collectedAfterQuiescent,
        nonOwnerCode,
        nonOwnerObjectPreserved,
        tornDownCode,
        tornDownObjectPreserved,
      },
    }
  },

  async "lsp-engine-pool"(ctx) {
    assert.equal(typeof core.createLspEnginePool, "function")
    const fixtures = ["first", "second", "third"].map((name) => {
      const workspace = path.join(ctx.workDir, `pool-${name}`)
      fs.mkdirSync(workspace, { recursive: true })
      ctx.trackStorage(workspace)
      const control = writeLspControl(workspace, {
        mode: "basic",
        capabilities: { textDocumentSync: 1 },
      })
      return { name, workspace, control }
    })
    const pool = core.createLspEnginePool({ maxEngines: 2, idleMs: 0 })
    const use = async (fixture) => {
      const lease = await pool.acquire({
        root: fixture.workspace,
        generation: "generation-1",
        createEngine: () => lspEngine(fixture.workspace, fixture.control),
      })
      try {
        const result = await lease.engine.execute(
          { action: "capabilities" },
          { invocation: lspInvocation(fixture.workspace) }
        )
        assert.equal(result.ok, true, JSON.stringify(result.error ?? null))
      } finally {
        await lease.release()
      }
    }
    let lruProcessShutdowns = 0
    let postDisposeRefused = false
    let boundStatistics
    try {
      await use(fixtures[0])
      await use(fixtures[1])
      await use(fixtures[0])
      await use(fixtures[2])
      await waitFor(() => evalLspRecordCounts(fixtures[1].control).shutdowns === 1)
      lruProcessShutdowns = evalLspRecordCounts(fixtures[1].control).shutdowns
      ctx.emit("lsp.pool.lru", {
        ...pool.statistics(),
        processShutdowns: lruProcessShutdowns,
      })
    } finally {
      await pool.dispose()
    }
    boundStatistics = pool.statistics()
    await assert.rejects(
      pool.acquire({
        root: fixtures[0].workspace,
        generation: "generation-1",
        createEngine: () => lspEngine(fixtures[0].workspace, fixtures[0].control),
      }),
      /disposed/
    )
    postDisposeRefused = true

    const idleFixtureWorkspace = path.join(ctx.workDir, "pool-idle")
    fs.mkdirSync(idleFixtureWorkspace, { recursive: true })
    ctx.trackStorage(idleFixtureWorkspace)
    const idleControl = writeLspControl(idleFixtureWorkspace, {
      mode: "basic",
      capabilities: { textDocumentSync: 1 },
    })
    const idlePool = core.createLspEnginePool({ maxEngines: 1, idleMs: 5 })
    const idleLease = await idlePool.acquire({
      root: idleFixtureWorkspace,
      generation: "generation-1",
      createEngine: () => lspEngine(idleFixtureWorkspace, idleControl),
    })
    try {
      const result = await idleLease.engine.execute(
        { action: "capabilities" },
        { invocation: lspInvocation(idleFixtureWorkspace) }
      )
      assert.equal(result.ok, true, JSON.stringify(result.error ?? null))
    } finally {
      await idleLease.release()
    }
    await waitFor(() => evalLspRecordCounts(idleControl).shutdowns === 1)
    // The server records shutdown before engine.dispose() settles; await the
    // pool retirement too so its counters describe the completed disposal.
    await idlePool.dispose()
    const idleStatistics = idlePool.statistics()
    ctx.emit("lsp.pool.idle", idleStatistics)

    const processShutdowns = [...fixtures.map((fixture) => fixture.control), idleControl].reduce(
      (total, control) => total + evalLspRecordCounts(control).shutdowns,
      0
    )
    const output = {
      maxEngines: boundStatistics.maxEngines,
      peakEngines: boundStatistics.peakEngines,
      created: boundStatistics.created,
      disposed: boundStatistics.disposed,
      lruEvictions: boundStatistics.evictions,
      lruProcessShutdowns,
      idleDisposals: idleStatistics.idleDisposals,
      enginesAfterDispose: boundStatistics.size + idlePool.statistics().size,
      postDisposeRefused,
      processShutdowns,
    }
    ctx.emit("lsp.pool.disposed", output)
    return { output }
  },

  async "lsp-navigation-definition"(ctx) {
    const { workspace, source, target } = lspWorkspace(ctx)
    const control = writeLspControl(workspace, {
      mode: "basic",
      capabilities: { textDocumentSync: 1, definitionProvider: true },
      definition: [
        {
          uri: "file://$ROOT/src/b.ts",
          range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } },
        },
        {
          uri: "file:///etc/outside-workspace.ts",
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      ],
    })
    const engine = lspEngine(workspace, control)
    try {
      const invocation = lspInvocation(workspace)
      if (!core.isSecureFileReadSupported()) {
        const result = await engine.execute(
          { action: "definition", file: source, position: { line: 0, character: 13 } },
          { invocation }
        )
        assert.equal(result.ok, false)
        assert.equal(result.error.code, "unsupported")
        ctx.emit("lsp.unsupported", { reason: "secure-file-read" })
        return { output: null }
      }
      const result = await engine.execute(
        { action: "definition", file: source, position: { line: 0, character: 13 } },
        { invocation }
      )
      assert.equal(result.ok, true, JSON.stringify(result.error ?? null))
      assert.equal(result.serverResults.length, 1)
      assert.equal(result.serverResults[0].locations.length, 1)
      assert.equal(result.serverResults[0].filtered, 1)
      assert.equal(result.serverResults[0].locations[0].uri, core.pathToFileUri(target))
      ctx.emit("lsp.initialized", { server: "fake" })
      ctx.emit("lsp.definition", {
        locations: result.serverResults[0].locations.length,
        filtered: result.serverResults[0].filtered,
      })
      return { output: null }
    } finally {
      await engine.dispose()
    }
  },

  async "lsp-navigation-diagnostics"(ctx) {
    const { workspace, source } = lspWorkspace(ctx)
    const gate = path.join(workspace, ".control", "diagnostics-gate")
    const control = writeLspControl(workspace, {
      mode: "basic",
      capabilities: {
        textDocumentSync: 1,
        diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false },
      },
      responseGate: gate,
      pull: {
        kind: "full",
        resultId: "fixture-result",
        items: [
          {
            range: { start: { line: 0, character: 13 }, end: { line: 0, character: 19 } },
            severity: 1,
            code: 2322,
            source: "fixture",
            message: "Type is not assignable.",
          },
        ],
      },
    })
    const engine = lspEngine(workspace, control)
    try {
      const invocation = lspInvocation(workspace)
      if (!core.isSecureFileReadSupported()) {
        const result = await engine.execute({ action: "diagnostics", file: source }, { invocation })
        assert.equal(result.ok, false)
        assert.equal(result.error.code, "unsupported")
        ctx.emit("lsp.unsupported", { reason: "secure-file-read" })
        return { output: null }
      }
      const pending = engine.execute({ action: "diagnostics", file: source }, { invocation })
      await waitFor(() => fs.existsSync(`${gate}.waiting`), 10000)
      ctx.emit("lsp.diagnostics-requested", { source: "pull" })
      fs.writeFileSync(source, "export const answer: number = 'changed'\n")
      fs.writeFileSync(`${gate}.go`, "release")
      const result = await pending
      assert.equal(result.ok, true, JSON.stringify(result.error ?? null))
      assert.equal(result.serverResults[0].status, "stale")
      assert.ok(result.serverResults[0].diagnostics.length > 0)
      ctx.emit("lsp.diagnostics", {
        status: result.serverResults[0].status,
        diagnostics: result.serverResults[0].diagnostics.length,
      })
      return { output: null }
    } finally {
      await engine.dispose()
    }
  },

  async "lsp-recovery-abort"(ctx) {
    const workspace = path.join(ctx.workDir, "workspace")
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
    ctx.trackStorage(workspace)
    const source = path.join(workspace, "src", "a.ts")
    fs.writeFileSync(source, "export const answer: number = 42\n")
    const stats = fs.statSync(source)
    const bytes = fs.readFileSync(source)
    const journal = core.createLspTransactions({ root: workspace, host: "core" })
    const transactionId = "a".repeat(48)
    await journal.withRootLock(async (lock) => {
      const prepared = journal.reserve({
        transactionId,
        tokenHash: "b".repeat(64),
        principal: evalPrincipal(),
        operations: [
          {
            id: "op-0",
            kind: "replace",
            source,
            expectedHashes: { source: evalHash(bytes) },
            expectedIdentities: { source: evalIdentity(stats) },
            mode: stats.mode & 0o7777,
          },
        ],
        notificationIntents: [],
        lock,
      })
      journal.transition(
        prepared,
        (draft) => {
          draft.phase = "authorized"
        },
        { lock }
      )
    })
    ctx.emit("journal.prepared", { phase: "authorized", intents: 0 })
    const reconciled = await journal.reconcileStartup()
    assert.equal(reconciled.busy, false)
    const durable = journal.load(transactionId)
    assert.equal(durable.phase, "rolled_back")
    assert.equal(durable.outcome, "aborted-before-mutation")
    assert.ok(Number.isFinite(durable.resolvedAt))
    assert.equal(fs.readFileSync(source, "utf8"), "export const answer: number = 42\n")
    assert.equal(core.isJournalResolved(durable), true)
    ctx.emit("journal.startup-aborted", {
      phase: durable.phase,
      outcome: durable.outcome,
      mutationFree: true,
    })
    return { output: null }
  },

  async "lsp-recovery-rollback"(ctx) {
    const workspace = path.join(ctx.workDir, "workspace")
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
    ctx.trackStorage(workspace)
    const first = path.join(workspace, "src", "a.ts")
    const second = path.join(workspace, "src", "b.ts")
    fs.writeFileSync(first, "before-a\n")
    fs.writeFileSync(second, "before-b\n")
    const journal = core.createLspTransactions({ root: workspace, host: "core" })
    const resolvedAdapter = core.resolveSecureMutationAdapter(
      "core",
      workspace,
      evalMutationEvidence(workspace)
    )
    assert.equal(resolvedAdapter.supported, true)
    const before = {
      first: resolvedAdapter.stat(first),
      second: resolvedAdapter.stat(second),
    }
    const transactionId = "c".repeat(48)
    const transactionDirectory = path.join(
      workspace,
      ".omagents",
      "lsp",
      "transactions",
      transactionId
    )
    fs.mkdirSync(transactionDirectory, { recursive: true })
    const backupFirst = path.join(transactionDirectory, "op-0.backup")
    const backupSecond = path.join(transactionDirectory, "op-1.backup")
    fs.writeFileSync(backupFirst, "before-a\n")
    fs.writeFileSync(backupSecond, "before-b\n")
    // Simulate a mutation that happened before a crash: both files are at
    // their after state, and only the durable journal knows the before image.
    fs.writeFileSync(first, "after-a\n")
    fs.writeFileSync(second, "after-b\n")
    const after = {
      first: resolvedAdapter.stat(first),
      second: resolvedAdapter.stat(second),
    }
    await journal.withRootLock(async (lock) => {
      const prepared = journal.reserve({
        transactionId,
        tokenHash: "d".repeat(64),
        principal: evalPrincipal(),
        operations: [
          {
            id: "op-0",
            kind: "replace",
            source: first,
            expectedHashes: { source: before.first.contentHash },
            expectedIdentities: { source: before.first.identity },
            mode: before.first.mode,
            backupPath: backupFirst,
            state: "applied",
            afterHash: after.first.contentHash,
            afterIdentity: after.first.identity,
          },
          {
            id: "op-1",
            kind: "replace",
            source: second,
            expectedHashes: { source: before.second.contentHash },
            expectedIdentities: { source: before.second.identity },
            mode: before.second.mode,
            backupPath: backupSecond,
            state: "applied",
            afterHash: after.second.contentHash,
            afterIdentity: after.second.identity,
          },
        ],
        notificationIntents: [],
        lock,
      })
      journal.transition(
        prepared,
        (draft) => {
          draft.phase = "applying"
        },
        { lock }
      )
    })
    const reconciled = await journal.reconcileStartup()
    assert.equal(reconciled.busy, false)
    const recovered = journal.load(transactionId)
    assert.equal(recovered.phase, "recovery_required")
    ctx.emit("journal.recovery-required", { phase: recovered.phase })

    const edits = core.createLspEdits({
      host: "core",
      root: workspace,
      journal,
      resolveAdapter: () => resolvedAdapter,
    })
    const invocation = core.createInvocationContext({
      principal: evalPrincipal(),
      scope: {
        host: "core",
        profileId: "lifecycle-eval",
        parentSessionId: "lifecycle-eval-session",
      },
      trustedRoot: workspace,
    })
    const recoveryInspection = edits.inspectRecovery({ invocation, transactionId })
    const grant = core.createLspRecoveryGrant({
      host: "core",
      profileId: "lifecycle-eval",
      sessionId: "lifecycle-eval-session",
      root: workspace,
      transactionId,
      journalRevision: recoveryInspection.journalRevision,
      decision: "rollback",
      currentHashes: recoveryInspection.current,
      expectedIdentities: recoveryInspection.operations,
    })
    if (!core.isSecureFileReadSupported()) {
      // Rolling back a replace restores the before-image through the
      // Linux-only secure file read, so the decision must fail closed here
      // instead of accepting evidence the host cannot restore.
      await assert.rejects(
        edits.decideRecovery({ invocation, transactionId, decision: "rollback", grant }),
        (error) => error?.code === core.LSP_EDIT_ERROR_CODES.ROLLBACK_FAILED
      )
      const fenced = journal.load(transactionId)
      assert.equal(fenced.phase, "rollback_failed")
      ctx.emit("journal.rollback-fenced", { phase: fenced.phase })
      edits.dispose()
      return { output: null }
    }
    const outcome = await edits.decideRecovery({
      invocation,
      transactionId,
      decision: "rollback",
      grant,
    })
    assert.equal(outcome.transaction.outcome, "accepted-rollback")
    assert.equal(outcome.transaction.phase, "resolved")
    assert.equal(fs.readFileSync(first, "utf8"), "before-a\n")
    assert.equal(fs.readFileSync(second, "utf8"), "before-b\n")
    ctx.emit("journal.rollback-verified", {
      outcome: outcome.transaction.outcome,
      phase: outcome.transaction.phase,
    })
    // A later non-before state is never reported as a verified rollback.
    fs.writeFileSync(second, "external-change\n")
    const inspection = edits.inspectRecovery({ invocation, transactionId })
    assert.notEqual(inspection.current[1].state, "before")
    ctx.emit("journal.partial-observed", { state: inspection.current[1].state })
    edits.dispose()
    return { output: null }
  },

  async "pi-startup"(ctx) {
    const configDir = path.join(ctx.workDir, "pi-startup")
    ctx.trackStorage(configDir)
    const fake = createFakeRunner()
    const board = await createPiBoard({ core, configDir, runner: fake })
    try {
      ctx.emit("board.opened", { durable: true })
      const launched = await board.launchKeyed({
        parentSessionId: "eval-parent",
        description: "offline startup sample",
        prompt: "do the lifecycle task",
        cwd: ctx.root,
        launchKey: "eval-startup",
      })
      assert.equal(launched.action, "start")
      ctx.emit("launch.prepared", { attemptId: launched.attemptId, action: launched.action })
      const job = board.board.get(launched.job.id)
      assert.equal(job.executionState, "running")
      assert.equal(job.launch.admission, "admitted")
      ctx.emit("launch.admitted", { admission: job.launch.admission })
      ctx.emit("board.running", { state: job.executionState })
      return {
        output: {
          state: job.executionState,
          admission: job.launch.admission,
          host: job.host,
          attemptPersisted: job.launch.hostAttemptId === launched.attemptId,
        },
      }
    } finally {
      await board.dispose()
      ctx.emit("board.disposed")
    }
  },

  async "pi-settlement"(ctx) {
    const configDir = path.join(ctx.workDir, "pi-settlement")
    ctx.trackStorage(configDir)
    const fake = createFakeRunner()
    const board = await createPiBoard({ core, configDir, runner: fake })
    try {
      const job = await board.launch({
        parentSessionId: "eval-parent",
        description: "offline settlement sample",
        prompt: "do the lifecycle task",
      })
      ctx.emit("launch.running", { state: board.board.get(job.id).executionState })
      fake.last.emitExit({ state: "completed", resultSummary: "eval settled result" })
      ctx.emit("child.exit", { state: "completed" })
      // The Board lives in the shared service now, so settlement arrives over
      // RPC instead of being applied synchronously in this process.
      await waitFor(() => board.board.get(job.id)?.executionState === "completed")
      const current = board.board.get(job.id)
      assert.equal(current.executionState, "completed")
      assert.equal(current.notificationState, "pending")
      ctx.emit("job.terminal", {
        state: current.executionState,
        notification: current.notificationState,
      })
      const text = await board.snapshotText("eval-parent")
      return {
        output: {
          state: current.executionState,
          notification: current.notificationState,
          previewHasResult: text.includes("eval settled result"),
        },
      }
    } finally {
      await board.dispose()
    }
  },

  async "pi-cancellation"(ctx) {
    const configDir = path.join(ctx.workDir, "pi-cancellation")
    ctx.trackStorage(configDir)
    const fake = createFakeRunner()
    const board = await createPiBoard({ core, configDir, runner: fake })
    try {
      const job = await board.launch({
        parentSessionId: "eval-parent",
        description: "offline cancellation sample",
        prompt: "do the lifecycle task",
      })
      ctx.emit("launch.running", { state: board.board.get(job.id).executionState })
      assert.equal((await board.cancel(job.id)).executionState, "cancelling")
      ctx.emit("job.cancelling", { signals: fake.last.cancelled })
      await board.cancel(job.id)
      assert.equal(fake.last.cancelled, 1, "repeated cancellation must not send a second signal")
      assert.equal(board.board.get(job.id).executionState, "cancelling")
      fake.last.emitExit({ state: "cancelled" })
      await waitFor(() => board.board.get(job.id)?.executionState === "cancelled")
      const current = board.board.get(job.id)
      assert.equal(current.executionState, "cancelled")
      ctx.emit("job.terminal", { state: current.executionState })
      return {
        output: {
          state: current.executionState,
          cancelSignals: fake.last.cancelled,
          repeatedCancelIgnored: true,
        },
      }
    } finally {
      await board.dispose()
    }
  },

  async "pi-restart"(ctx) {
    const configDir = path.join(ctx.workDir, "pi-restart")
    ctx.trackStorage(configDir)
    const fake = createFakeRunner()
    const first = await createPiBoard({ core, configDir, runner: fake })
    const job = await first.launch({
      parentSessionId: "eval-parent",
      description: "offline restart sample",
      prompt: "do the lifecycle task",
    })
    ctx.emit("launch.running", { state: first.board.get(job.id).executionState })
    await first.dispose()
    ctx.emit("board.disposed")

    const second = await createPiBoard({ core, configDir, runner: createFakeRunner() })
    try {
      ctx.emit("board.reopened")
      // Pi session shutdown interrupts live children; the shared service records
      // that outcome and a reopened client reads it back.
      await waitFor(() => second.board.get(job.id)?.executionState === "interrupted")
      const recovered = second.board.get(job.id)
      assert.equal(recovered.id, job.id)
      assert.equal(recovered.executionState, "interrupted")
      assert.equal(recovered.notificationState, "pending")
      assert.equal(recovered.error.code, "HOST_RESTARTED")
      ctx.emit("job.interrupted", { code: recovered.error.code })
      ctx.setRecovery({ applicable: true, outcome: "interrupted", code: recovered.error.code })
      return {
        output: {
          state: recovered.executionState,
          code: recovered.error.code,
          notification: recovered.notificationState,
        },
      }
    } finally {
      await second.dispose()
    }
  },

  async "runner-settlement"(ctx) {
    const supervisor = createFakeSupervisor()
    const artifacts = createFakeArtifacts()
    const running = startRunnerHandle({ supervisor, artifacts })
    ctx.emit("runner.started")
    running.entry.spawn()
    ctx.emit("runner.spawned", { pid: 222 })
    running.entry.writeStdout(jsonl(OK_RECORDS))
    running.entry.exit(0)
    running.entry.close()
    await waitFor(() => running.exits.length === 1)
    ctx.emit("runner.exit", { state: running.exits[0].state })
    await waitFor(() => running.reapings.at(-1)?.parserEnded === true)
    const exit = running.exits[0]
    assert.equal(exit.state, "completed")
    assert.equal(exit.resultSummary, "lifecycle fixture result")
    assert.equal(exit.reaping.direct, "exited")
    assert.equal(exit.reaping.stdout, "clean")
    assert.equal(exit.reaping.stderr, "clean")
    assert.equal(exit.reaping.parserEnded, true)
    assert.equal(exit.result.artifacts.length, 2)
    assert.ok(exit.result.artifacts.every((ref) => ref.complete === true))
    ctx.emit("runner.settled", { direct: exit.reaping.direct, stdout: exit.reaping.stdout })
    ctx.setTokens(OK_TOKENS)
    return {
      output: {
        state: exit.state,
        direct: exit.reaping.direct,
        stdout: exit.reaping.stdout,
        parserEnded: exit.reaping.parserEnded,
        completeArtifacts: exit.result.artifacts.length,
      },
    }
  },

  async "runner-output-overflow"(ctx) {
    const supervisor = createFakeSupervisor()
    const artifacts = createFakeArtifacts()
    const running = startRunnerHandle({ supervisor, artifacts, limits: { maxBytes: 32 } })
    ctx.emit("runner.started")
    running.entry.spawn()
    running.entry.writeStdout("x".repeat(200))
    running.entry.exit(0)
    running.entry.close()
    await waitFor(() => running.exits.length === 1)
    const exit = running.exits[0]
    ctx.emit("runner.exit", { state: exit.state, code: exit.error?.code })
    assert.equal(exit.state, "failed")
    assert.equal(exit.error.code, "STDIO_OVERFLOW")
    assert.equal(exit.reaping.failedSafe, false)
    const refs = exit.result?.artifacts ?? []
    assert.equal(refs.length, 2)
    const incomplete = refs.filter((ref) => ref.complete === false).length
    assert.ok(incomplete >= 1, "truncated output must keep at least one incomplete artifact")
    ctx.emit("runner.settled", { code: exit.error.code, incomplete })
    ctx.addFailureClass("output-overflow")
    ctx.setTokens(OK_TOKENS)
    return {
      output: {
        state: exit.state,
        code: exit.error.code,
        failedSafe: exit.reaping.failedSafe,
        artifacts: refs.length,
        incompleteArtifacts: incomplete,
      },
    }
  },

  async "runner-reaping"(ctx) {
    const supervisor = createFakeSupervisor()
    const running = startRunnerHandle({ supervisor })
    ctx.emit("runner.started")
    running.entry.spawn()
    running.entry.writeStdout(jsonl(OK_RECORDS))
    running.entry.exit(0)
    running.entry.close()
    await waitFor(() => running.exits.length === 1)
    const before = running.reapings.at(-1)?.lateBytes ?? 0
    running.entry.stdout.emit("data", Buffer.from('{"late":true}\n'))
    await waitFor(() => (running.reapings.at(-1)?.lateBytes ?? 0) > before)
    const exit = running.exits[0]
    assert.equal(running.exits.length, 1, "late output must not create a second terminal event")
    assert.equal(exit.state, "completed")
    ctx.emit("runner.settled", { state: exit.state })
    ctx.emit("runner.late-output", { lateBytes: running.reapings.at(-1).lateBytes })
    ctx.setTokens(OK_TOKENS)
    return {
      output: {
        state: exit.state,
        lateOutputObserved: true,
        terminalEvents: running.exits.length,
      },
    }
  },

  async "watch-projection"(ctx) {
    let now = 1_000
    const profileId = "eval-profile"
    const host = "opencode-v2"
    const board = new core.JobBoard({ profileId, clock: () => now })
    try {
      const invocation = core.createInvocationContext({
        principal: { host, profileId, sessionId: "session-a", kind: "local" },
        scope: { host, profileId, parentSessionId: "parent-a" },
      })
      const visible = board.registerLaunch({
        host,
        hostTaskId: "visible-task",
        parentSessionId: "parent-a",
        agent: "explore",
        description: "visible job",
      })
      const visibleHash = () =>
        core.stableWatchProjectionHash(core.toPublicJobDtos(board.list(), invocation, { now }))
      const baseline = visibleHash()
      ctx.emit("watch.baseline", {
        total: core.buildScopedJobStatus(board, invocation, { now }).total,
      })

      now += 5_000
      assert.equal(
        visibleHash(),
        baseline,
        "clock movement alone must not change the watch projection"
      )
      ctx.emit("watch.clock-advanced", { stillStable: true })

      const hidden = board.registerLaunch({
        host,
        hostTaskId: "hidden-task",
        parentSessionId: "parent-b",
        agent: "explore",
        description: "hidden job",
      })
      assert.equal(
        visibleHash(),
        baseline,
        "an invisible job must not change the visible projection"
      )
      ctx.emit("watch.invisible-job", { hidden: hidden.id })

      const status = core.buildScopedJobStatus(board, invocation, { now })
      assert.equal(status.total, 1)
      board.markTerminal(visible.id, { state: "completed", resultSummary: "done" })
      assert.notEqual(
        visibleHash(),
        baseline,
        "a visible terminal change must change the projection"
      )
      ctx.emit("watch.visible-change", { changed: true })

      let crossScopeDenied = false
      try {
        core.toPublicJobDto(hidden, invocation, { now })
      } catch (error) {
        crossScopeDenied = error instanceof core.AuthorizationError
      }
      ctx.emit("watch.cross-scope", { denied: crossScopeDenied })
      assert.equal(crossScopeDenied, true)
      return {
        output: {
          clockStable: true,
          invisibleStable: true,
          visibleChanged: true,
          crossScopeDenied,
          scopeCount: status.total,
        },
      }
    } finally {
      await board.close()
    }
  },

  async "snapshot-schema-rejection"(ctx) {
    const directory = path.join(ctx.workDir, "snapshot")
    fs.mkdirSync(directory, { recursive: true })
    ctx.trackStorage(directory)
    const filePath = path.join(directory, "jobs.json")
    const original = `{\n  "version": 3, "revision": 7,\n  "jobs": [],\n  "futureOnlyField": {"nested":[1,2,3]}\n}`
    fs.writeFileSync(filePath, original, "utf8")
    ctx.emit("snapshot.written", { version: 3 })

    const store = new core.JsonJobStore({ filePath })
    const failure = await store.load().then(
      () => undefined,
      (error) => error
    )
    assert.ok(failure, "a future snapshot must be rejected")
    assert.equal(failure.name, "UnsupportedJobSnapshotVersionError")
    assert.equal(failure.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
    assert.equal(failure.version, 3)
    ctx.emit("snapshot.rejected", { code: failure.code })

    const empty = {
      version: 2,
      revision: 0,
      jobs: [],
      parents: [],
      deliveries: [],
      checkpoints: [],
      tombstones: [],
    }
    let refused = 0
    for (const operation of [
      () => store.load(),
      () => store.save(empty),
      () => store.flush(),
      () => store.close(),
    ]) {
      await operation().then(
        () => {
          throw new Error("a future snapshot store must refuse every durable operation")
        },
        () => {
          refused += 1
        }
      )
    }
    assert.equal(refused, 4)
    const diagnostics = store.diagnostics
    assert.equal(diagnostics[0].code, "ERR_JOB_STORE_UNSUPPORTED_VERSION")
    assert.equal(fs.readFileSync(filePath, "utf8"), original)
    const entries = fs.readdirSync(directory)
    assert.deepEqual(entries, ["jobs.json"])
    ctx.emit("snapshot.operations-refused", { refused, entries: entries.length })
    ctx.addFailureClass("schema")
    return {
      output: {
        code: diagnostics[0].code,
        version: diagnostics[0].version,
        bytesPreserved: true,
        quarantineFiles: entries.length - 1,
        refusedOperations: refused,
      },
    }
  },

  async "authorization-violation"(ctx) {
    const profileId = "eval-profile"
    const host = "opencode-v2"
    const board = new core.JobBoard({ profileId })
    try {
      const invocation = core.createInvocationContext({
        principal: { host, profileId, sessionId: "session-a", kind: "local" },
        scope: { host, profileId, parentSessionId: "parent-a" },
      })
      const visible = board.registerLaunch({
        host,
        hostTaskId: "scope-visible",
        parentSessionId: "parent-a",
        agent: "explore",
        description: "visible",
      })
      const hidden = board.registerLaunch({
        host,
        hostTaskId: "scope-hidden",
        parentSessionId: "parent-b",
        agent: "explore",
        description: "hidden",
      })
      const status = core.buildScopedJobStatus(board, invocation)
      assert.equal(status.total, 1)
      assert.equal(status.tasks[0].id, visible.id)
      ctx.emit("scope.baseline", { total: status.total })

      let crossScopeDenied = false
      try {
        core.toPublicJobDto(hidden, invocation)
      } catch (error) {
        crossScopeDenied = error instanceof core.AuthorizationError
      }
      assert.equal(crossScopeDenied, true)
      ctx.emit("dto.cross-scope", { denied: crossScopeDenied })

      const artifact = {
        artifactId: "a".repeat(64),
        owner: {
          kind: "job",
          host,
          profileId,
          parentSessionId: "parent-a",
          jobId: visible.id,
        },
      }
      const crossJobArtifactDenied =
        core.authorizeArtifactRead(artifact, invocation, { job: hidden }) === false
      assert.equal(crossJobArtifactDenied, true)
      ctx.emit("artifact.cross-job", { denied: crossJobArtifactDenied })

      const unknownDenied =
        board.get("00000000-0000-4000-8000-000000000000") === undefined &&
        core.isJobAuthorized(undefined, invocation) === false
      assert.equal(unknownDenied, true)
      ctx.emit("job.unknown", { denied: unknownDenied })
      ctx.addFailureClass("authorization")
      return {
        output: {
          scopeCount: status.total,
          crossScopeDenied,
          crossJobArtifactDenied,
          unknownDenied,
        },
      }
    } finally {
      await board.close()
    }
  },

  async "cache-evidence"(ctx) {
    const fixturePath = path.join(ctx.fixtureDirectory, "cache-evidence.json")
    const evidence = JSON.parse(fs.readFileSync(fixturePath, "utf8"))
    ctx.emit("cache-evidence.loaded", { fixture: "cache-evidence.json" })
    const result = evaluateCacheEvidence(evidence, {
      expectedModel: { id: evidence.model.id, version: evidence.model.version },
    })
    assert.equal(result.valid, true, result.failures.join("; "))
    assert.equal(result.claimsImprovement, false)
    ctx.emit("cache-evidence.validated", {
      arms: Object.keys(evidence.arms),
      valid: result.valid,
    })
    return {
      output: {
        valid: result.valid,
        modelId: evidence.model.id,
        modelVersion: evidence.model.version,
        arms: Object.keys(evidence.arms),
      },
    }
  },
}

// ---------------------------------------------------------------------------
// Execution and artifacts
// ---------------------------------------------------------------------------

function createRecorder() {
  const trace = []
  const spans = []
  let seq = 0
  const started = performance.now()
  return {
    trace,
    spans,
    emit(type, detail) {
      if (typeof type !== "string" || type.length === 0)
        throw new TypeError("trace type is required")
      const record = {
        schemaVersion: 1,
        seq: ++seq,
        at: Math.max(0, Number((performance.now() - started).toFixed(3))),
        type,
      }
      if (detail !== undefined) record.detail = detail
      trace.push(record)
    },
    span(kind, start, end, label) {
      if (kind !== "model" && kind !== "tool")
        throw new TypeError("span kind must be model or tool")
      spans.push({ kind, startMs: start, endMs: Math.max(start, end), ...(label ? { label } : {}) })
    },
  }
}

function unionDuration(spans) {
  const intervals = spans
    .map((span) => [Math.max(0, span.startMs), Math.max(0, span.endMs)])
    .sort((left, right) => left[0] - right[0])
  let total = 0
  let current
  for (const interval of intervals) {
    if (current === undefined) {
      current = [...interval]
      continue
    }
    if (interval[0] <= current[1]) current[1] = Math.max(current[1], interval[1])
    else {
      total += current[1] - current[0]
      current = [...interval]
    }
  }
  if (current !== undefined) total += current[1] - current[0]
  return total
}

function metricsFrom({
  caseDef,
  host,
  recorder,
  startedAt,
  beforeRss,
  storageDirs,
  tokens,
  cost,
  recovery,
  failureClasses,
}) {
  const afterRss = process.memoryUsage().rss
  const maxRss = process.resourceUsage().maxRSS * 1024
  const wallTimeMs = Math.max(0, Number((performance.now() - startedAt).toFixed(3)))
  const modelTimeMs = Number(
    recorder.spans
      .filter((span) => span.kind === "model")
      .reduce((total, span) => total + (span.endMs - span.startMs), 0)
      .toFixed(3)
  )
  const toolUnionTimeMs = Number(
    unionDuration(recorder.spans.filter((span) => span.kind === "tool")).toFixed(3)
  )
  const storageBytes = storageDirs.reduce(
    (total, directory) => total + directoryBytes(directory),
    0
  )
  return {
    schemaVersion: 1,
    caseId: caseDef.id,
    host,
    suite: caseDef.suite,
    wallTimeMs,
    modelTimeMs,
    toolUnionTimeMs,
    timingSource: recorder.spans.length > 0 ? "measured" : "none",
    tokens: {
      input: tokens.input,
      output: tokens.output,
      total: tokens.total,
      source: tokens.source,
    },
    cost: { valueUsd: cost.valueUsd, source: cost.source },
    rssBytes: {
      before: Math.max(0, Math.round(beforeRss)),
      // maxRSS is the Node process's lifetime high-water mark, not a per-case
      // peak; before/after stay case-local.
      processLifetimePeak: Math.max(0, Math.round(Math.max(beforeRss, afterRss, maxRss))),
      after: Math.max(0, Math.round(afterRss)),
    },
    storageBytes,
    recovery,
    failureClasses,
  }
}

function zeroMetrics({ caseDef, host, beforeRss }) {
  const now = process.memoryUsage().rss
  const maxRss = process.resourceUsage().maxRSS * 1024
  return {
    schemaVersion: 1,
    caseId: caseDef.id,
    host,
    suite: caseDef.suite,
    wallTimeMs: 0,
    modelTimeMs: 0,
    toolUnionTimeMs: 0,
    timingSource: "none",
    tokens: { input: 0, output: 0, total: 0, source: "none" },
    cost: { valueUsd: null, source: "none" },
    rssBytes: {
      before: Math.max(0, Math.round(beforeRss)),
      // Skipped/unproven records still expose the real process high-water mark;
      // only before/after are case-local.
      processLifetimePeak: Math.max(0, Math.round(Math.max(beforeRss, now, maxRss))),
      after: Math.max(0, Math.round(now)),
    },
    storageBytes: 0,
    recovery: { applicable: false, outcome: null, code: null },
    failureClasses: [],
  }
}

function validityOf({
  caseDef,
  host,
  status,
  reasons = [],
  failureClass = null,
  attempts = 0,
  outputEquivalent = null,
  passAt1 = null,
}) {
  return {
    schemaVersion: 1,
    caseId: caseDef.id,
    suite: caseDef.suite,
    host,
    status,
    passAt1,
    outputEquivalent,
    attempts,
    failureClass,
    reasons,
  }
}

function assertTraceExpectations(caseDef, trace) {
  const types = new Set(trace.map((record) => record.type))
  for (const required of caseDef.expect.traceIncludes ?? []) {
    assert.ok(types.has(required), `trace is missing ${required}`)
  }
  for (const forbidden of caseDef.expect.traceExcludes ?? []) {
    assert.ok(!types.has(forbidden), `trace must not contain ${forbidden}`)
  }
}

async function writeCaseArtifacts({ output, host, caseDef, trace, metrics, validity }) {
  const directory = path.join(output, host, caseDef.id)
  fs.mkdirSync(directory, { recursive: true })
  const traceText =
    trace.length === 0 ? "" : `${trace.map((record) => JSON.stringify(record)).join("\n")}\n`
  fs.writeFileSync(path.join(directory, "trace.jsonl"), traceText)
  fs.writeFileSync(path.join(directory, "metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`)
  fs.writeFileSync(path.join(directory, "validity.json"), `${JSON.stringify(validity, null, 2)}\n`)
}

async function executeCase({ caseDef, root, output, host, workRoot, schema, implementation }) {
  const caseWorkDir = path.join(workRoot, caseDef.id)
  fs.mkdirSync(caseWorkDir, { recursive: true })
  const beforeRss = process.memoryUsage().rss
  const startedAt = performance.now()
  const recorder = createRecorder()
  const storageDirs = []
  let tokens = { input: 0, output: 0, total: 0, source: "none" }
  let cost = { valueUsd: null, source: "none" }
  let recovery = { applicable: false, outcome: null, code: null }
  const failureClasses = []

  const implementationStatus =
    implementation?.[caseDef.suite] ?? suiteImplementationStatus({ root, suite: caseDef.suite })
  const hostApplicable = caseDef.hosts.includes(host)

  // An unavailable owning implementation is never hidden by a host filter:
  // that would turn an unproven suite into a successful all-skipped run.
  if (!implementationStatus.available) {
    const validity = validityOf({
      caseDef,
      host,
      status: "unproven",
      reasons: [
        `${implementationStatus.code}:${caseDef.suite}`,
        ...(implementationStatus.missing ?? []).map((entry) => `MISSING:${entry}`),
      ],
    })
    const metrics = zeroMetrics({ caseDef, host, beforeRss })
    await writeCaseArtifacts({ output, host, caseDef, trace: [], metrics, validity })
    return { caseId: caseDef.id, suite: caseDef.suite, host, trace: [], metrics, validity }
  }

  if (!hostApplicable) {
    const validity = validityOf({
      caseDef,
      host,
      status: "skipped",
      reasons: [`HOST_NOT_SELECTED:${host}`],
    })
    const metrics = zeroMetrics({ caseDef, host, beforeRss })
    await writeCaseArtifacts({ output, host, caseDef, trace: [], metrics, validity })
    return { caseId: caseDef.id, suite: caseDef.suite, host, trace: [], metrics, validity }
  }

  const handler = SCENARIOS[caseDef.scenario]
  if (handler === undefined) {
    const validity = validityOf({
      caseDef,
      host,
      status: "unproven",
      reasons: [`SCENARIO_NOT_IMPLEMENTED:${caseDef.scenario}`],
    })
    const metrics = zeroMetrics({ caseDef, host, beforeRss })
    await writeCaseArtifacts({ output, host, caseDef, trace: [], metrics, validity })
    return { caseId: caseDef.id, suite: caseDef.suite, host, trace: [], metrics, validity }
  }

  const ctx = {
    caseDef,
    root,
    host,
    workDir: caseWorkDir,
    fixtureDirectory: path.join(root, "evals", "lifecycle", "fixtures"),
    emit: (type, detail) => recorder.emit(type, detail),
    span: (kind, start, end, label) => recorder.span(kind, start, end, label),
    trackStorage: (directory) => storageDirs.push(directory),
    setTokens: (value) => {
      tokens = {
        input: value.input,
        output: value.output,
        total: value.total,
        source: value.source,
      }
    },
    setCost: (value) => {
      cost = { valueUsd: value.valueUsd, source: value.source }
    },
    setRecovery: (value) => {
      recovery = {
        applicable: value.applicable === true,
        outcome: value.outcome ?? null,
        code: value.code ?? null,
      }
    },
    addFailureClass: (value) => {
      if (!failureClasses.includes(value)) failureClasses.push(value)
    },
  }

  try {
    const result = (await handler(ctx)) ?? {}
    assertTraceExpectations(caseDef, recorder.trace)
    const expectedFailureClasses = caseDef.expect.failureClasses ?? []
    assert.deepEqual(
      [...failureClasses].sort(),
      [...expectedFailureClasses].sort(),
      "declared failure classes do not match the sample"
    )
    if (Object.hasOwn(caseDef.expect, "output")) {
      assert.deepEqual(
        result.output,
        caseDef.expect.output,
        "sample output does not match the expected canonical result"
      )
    }
    const metrics = metricsFrom({
      caseDef,
      host,
      recorder,
      startedAt,
      beforeRss,
      storageDirs,
      tokens,
      cost,
      recovery,
      failureClasses,
    })
    const validity = validityOf({
      caseDef,
      host,
      status: "pass",
      attempts: 1,
      outputEquivalent: Object.hasOwn(caseDef.expect, "output") ? true : null,
      passAt1: true,
    })
    validateAgainstSchema(metrics, schema.$defs.metrics, { rootSchema: schema })
    validateAgainstSchema(validity, schema.$defs.validity, { rootSchema: schema })
    await writeCaseArtifacts({ output, host, caseDef, trace: recorder.trace, metrics, validity })
    return {
      caseId: caseDef.id,
      suite: caseDef.suite,
      host,
      trace: recorder.trace,
      metrics,
      validity,
    }
  } catch (error) {
    const metrics = metricsFrom({
      caseDef,
      host,
      recorder,
      startedAt,
      beforeRss,
      storageDirs,
      tokens,
      cost,
      recovery,
      failureClasses,
    })
    const failureClass = error?.failureClass ?? "assertion"
    const validity = validityOf({
      caseDef,
      host,
      status: "fail",
      reasons: [error?.message ?? String(error)],
      failureClass,
      attempts: 1,
      outputEquivalent: Object.hasOwn(caseDef.expect, "output") ? false : null,
      passAt1: false,
    })
    await writeCaseArtifacts({ output, host, caseDef, trace: recorder.trace, metrics, validity })
    return {
      caseId: caseDef.id,
      suite: caseDef.suite,
      host,
      trace: recorder.trace,
      metrics,
      validity,
    }
  }
}

export async function runLifecycleEval({
  root = ROOT,
  suite = DEFAULT_SUITE,
  caseIds = [],
  host,
  output,
  echo = true,
  cases,
  implementation,
} = {}) {
  if (host !== undefined && !LIFECYCLE_HOSTS.includes(host)) {
    throw new LifecycleUsageError(`--host must be one of ${LIFECYCLE_HOSTS.join(", ")}`)
  }
  const loaded = loadLifecycleCases({ root, cases })
  const selection = resolveSuiteSelection({ suite, caseIds, cases: loaded.cases, implementation })

  const outputDirectory = path.resolve(
    output ??
      path.join(root, ".omagents", "lifecycle-eval", new Date().toISOString().replace(/[:.]/g, "-"))
  )
  fs.mkdirSync(outputDirectory, { recursive: true })
  const workRoot = path.join(outputDirectory, ".work")
  fs.rmSync(workRoot, { recursive: true, force: true })
  fs.mkdirSync(workRoot, { recursive: true })

  const results = []
  for (const { entry, implementation: status } of selection.selected) {
    const caseHost = host ?? entry.hosts[0]
    if (echo) {
      process.stdout.write(
        `${entry.suite}/${entry.id} [${caseHost}]${status.available ? "" : ` (${status.code})`}...`
      )
    }
    const result = await executeCase({
      caseDef: entry,
      root,
      output: outputDirectory,
      host: caseHost,
      workRoot,
      schema: loaded.schema,
      implementation: { ...(implementation ?? {}), ...Object.fromEntries(selection.statuses) },
    })
    results.push(result)
    if (echo) process.stdout.write(` ${result.validity.status}\n`)
  }

  const counts = { pass: 0, fail: 0, unproven: 0, skipped: 0 }
  for (const result of results) counts[result.validity.status] += 1
  const executed = counts.pass + counts.fail
  const applicable = counts.pass + counts.fail + counts.unproven
  // A zero-executed selection is explicitly not proven: skips are not evidence.
  const outcome =
    counts.fail > 0
      ? "failed"
      : counts.unproven > 0
        ? "unproven"
        : counts.pass === 0
          ? "not-proven"
          : "passed"
  const passed = outcome === "passed"

  const summary = {
    schemaVersion: LIFECYCLE_EVAL_SCHEMA_VERSION,
    suite,
    ...(host === undefined ? {} : { host }),
    passed,
    outcome,
    executed,
    applicable,
    counts,
    fingerprints: {
      ...loaded.fingerprints,
      runnerSha256: sha256(fs.readFileSync(fileURLToPath(import.meta.url))),
    },
    results,
  }
  validateAgainstSchema(summary, loaded.schema.$defs.summary, { rootSchema: loaded.schema })
  fs.writeFileSync(
    path.join(outputDirectory, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`
  )
  if (echo) {
    process.stdout.write(
      `\n${passed ? "PASS" : "NOT PROVEN"} (${outcome}): ${counts.pass} pass, ${counts.fail} fail, ${
        counts.unproven
      } unproven, ${counts.skipped} skipped, ${applicable} applicable\nOutput: ${outputDirectory}\n`
    )
  }
  return summary
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseRunnerArgs(argv = []) {
  const options = {
    suite: DEFAULT_SUITE,
    caseIds: [],
    host: undefined,
    output: undefined,
    quiet: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const next = () => {
      const value = argv[++index]
      if (value === undefined) throw new LifecycleUsageError(`${argument} requires a value`)
      return value
    }
    if (argument === "--suite") options.suite = next()
    else if (argument === "--case") options.caseIds.push(...next().split(",").filter(Boolean))
    else if (argument === "--host") options.host = next()
    else if (argument === "--output") options.output = next()
    else if (argument === "--json") options.json = true
    else if (argument === "--quiet") options.quiet = true
    else if (argument === "--help" || argument === "-h") options.help = true
    else throw new LifecycleUsageError(`Unknown argument: ${argument}`)
  }
  return options
}

const USAGE =
  "usage: node evals/lifecycle/runner.js [--suite core|lsp-navigation|lsp-recovery|all] " +
  "[--case <id>] [--host <host>] [--output <dir>] [--json] [--quiet]"

function isMainModule() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(entry).href
  } catch {
    return false
  }
}

async function main() {
  let options
  try {
    options = parseRunnerArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`)
    process.exit(error.exitCode ?? 2)
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  try {
    const summary = await runLifecycleEval({
      suite: options.suite,
      caseIds: options.caseIds,
      host: options.host,
      output: options.output,
      echo: options.quiet !== true && options.json !== true,
    })
    if (options.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    process.exit(summary.passed ? 0 : 1)
  } catch (error) {
    if (error instanceof LifecycleUsageError) {
      process.stderr.write(`${error.message}\n${USAGE}\n`)
      process.exit(error.exitCode ?? 2)
    }
    process.stderr.write(`${error.stack || error.message}\n`)
    process.exit(error.exitCode ?? 1)
  }
}

if (isMainModule()) {
  await main()
}
