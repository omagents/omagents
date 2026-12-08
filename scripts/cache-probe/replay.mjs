// Deterministic Gate 2 variant sequences replayed through the exact `@opencode/ai`
// request path (Task 3). Test-only tooling; not product code.
//
//   node scripts/cache-probe/replay.mjs --dry-run     (pure; no host process, no HTTP)
//   node scripts/cache-probe/replay.mjs --wire-check  (local loopback; no external network)
//
// `buildSequences({ runId, stablePadTokens })` builds the five fixed synthetic
// sequences (C3): no-board, board-update, board-remove, tool-append, fresh-turn.
// Each is an array of pure synthetic requests whose last user message carries a
// Board text part (or `board: null`), placed per variant by `renderVariant`.
//
// `replayVariant({ variant, sequence, provider, model, budget })` converts those
// requests into `LLMRequestInput` via `Message.user/assistant/tool` builders and
// sends each through `client.stream` (never `request`, never POSTing hook-level
// JSON). This is the exact AI translation the host uses, so the host's automatic
// cache-policy markers are retained.

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { normalizeUsage, runTotals } from "./analyze.mjs"
import { startLoopback } from "./loopback.mjs"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "../..")
const CACHE_EXPERIMENTS_DIR = join(repoRoot, ".omagents", "cache-experiments")
const DEFAULT_GATE1_RESULT_PATH = join(CACHE_EXPERIMENTS_DIR, "gate1", "gate1-result.json")

// `@opencode/ai@2.4.5` is obtained once with `npm pack` and installed (with
// `--ignore-scripts`) beneath `.omagents/cache-experiments/ai-runtime/`. It is
// metadata/readable source only; it is never added to any package.json. Version
// and tarball integrity are asserted before use (R1), and the package version is
// additionally tied to the installed `opencode` host version.
const AI_RUNTIME_DIR =
  process.env.OMAGENTS_AI_RUNTIME_DIR ||
  join(CACHE_EXPERIMENTS_DIR, "ai-runtime", "node_modules", "@opencode", "ai")
const EXPECTED_AI_VERSION = "2.4.5"
const EXPECTED_AI_INTEGRITY =
  "sha512-RgG3uVyOAbq2d3wzWb4zULydn6fke7iVuuAQyf+GdtnWFMItuwvXGYnhI5PDvH7xKQtrZyYPVPLY+ESnX78a5g=="
const HOST_VERSION_TIMEOUT_MS = 10000

const PROVIDER_ID = "probe"
const MODEL_ID = "probe-model"
const API_KEY = "probe"
const AI_PROTOCOL = "anthropic"

// Run-ID slot: fixed width and fixed alphabet. String width/alphabet alone is
// not evidence of token equivalence; that check is recorded, never claimed (C4).
const RUN_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
const RUN_ID_WIDTH = 8
const RUN_ID_PATTERN = /^[A-Z0-9]{8}$/
const RUN_ID_PLACEHOLDER = "<RUN_ID>"

const BOARD_SENTINEL = "OMAGENTS_SYNTHETIC_BOARD"
const BOOTSTRAP = "SYNTHETIC_BOOTSTRAP"

export const VARIANTS = ["A", "B", "C"]
export const SEQUENCE_NAMES = [
  "no-board",
  "board-update",
  "board-remove",
  "tool-append",
  "fresh-turn",
]
export const DECLARED_REQUEST_COUNTS = Object.freeze({
  "no-board": 3,
  "board-update": 3,
  "board-remove": 3,
  "tool-append": 3,
  "fresh-turn": 3,
})

// Stable payload (fixed across every run, request, and variant). The run-ID
// slot sits at the very start of the first stable text part, before the
// bootstrap and every candidate message breakpoint (C4).
const STABLE_SYSTEM = [
  { type: "text", text: "You are a synthetic cache probe. Answer with fixed text only." },
  { type: "text", text: "Stable instruction block for system-boundary stability." },
]

const TOOLS = [
  {
    name: "probe_read",
    description: "Read a value from the synthetic probe store.",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  },
  {
    name: "probe_write",
    description: "Write a value to the synthetic probe store.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" }, value: { type: "string" } },
      required: ["key", "value"],
    },
  },
]

const STABLE_ALPHA = "stable prefix alpha block"
const STABLE_BETA = "stable body beta block"
const STABLE_GAMMA = "stable body gamma block"
const STABLE_DELTA = "stable continuation delta block"
const STABLE_EPSILON = "stable continuation epsilon block"
const STABLE_ZETA = "stable continuation zeta block"
const STABLE_ETA = "stable continuation eta block"

const BOARD_EMPTY = `${BOARD_SENTINEL} [no active jobs]\n`
const BOARD_OUTCOME_A = `${BOARD_SENTINEL} [job alpha] pending: result-a\n`
const BOARD_OUTCOME_B = `${BOARD_SENTINEL} [job alpha] pending: result-b\n`

// Documented, deterministic padding unit. Task 4 may pass `stablePadTokens` to
// grow the fixed stable prefix above a model's documented cacheable minimum.
const STABLE_PAD_UNIT = "stable synthetic padding segment for cache minimum. "
// Documented approximation only: characters / 4. This is NOT a tokenizer and is
// never evidence of token equivalence; Task 4 proves equivalence separately.
const CHARS_PER_TOKEN_APPROXIMATION = 4

// ---------------------------------------------------------------------------
// Run-ID and pure content helpers
// ---------------------------------------------------------------------------

/** Deterministic fixed-width run ID from a string seed. */
export function makeRunId(...parts) {
  const digest = createHash("sha256").update(parts.join(":")).digest()
  let out = ""
  for (let i = 0; i < RUN_ID_WIDTH; i++) out += RUN_ID_ALPHABET[digest[i] % RUN_ID_ALPHABET.length]
  return out
}

function assertValidRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      `runId must match ${RUN_ID_PATTERN} (fixed-width), got ${JSON.stringify(runId)}`
    )
  }
}

/** Deterministic synthetic padding text of (approximately) `tokens` * 4 chars. */
export function stablePaddingForTokens(tokens) {
  if (!Number.isFinite(tokens) || tokens < 0) {
    throw new Error(`stablePadTokens must be a non-negative number, got ${JSON.stringify(tokens)}`)
  }
  const targetChars = Math.ceil(tokens * CHARS_PER_TOKEN_APPROXIMATION)
  if (targetChars === 0) return ""
  const repeats = Math.ceil(targetChars / STABLE_PAD_UNIT.length)
  return STABLE_PAD_UNIT.repeat(repeats).slice(0, targetChars)
}

/**
 * Concatenate the fixed request prefix (tool schemas + system parts + the first
 * stable user turn) from the first request of a sequence. This is the synthetic
 * stable payload whose size must exceed a model's documented cacheable minimum.
 */
export function stablePrefixText(sequence) {
  if (!Array.isArray(sequence) || sequence.length === 0) return ""
  const request = sequence[0]
  const parts = []
  parts.push(JSON.stringify(request.tools ?? []))
  for (const part of request.system ?? []) {
    if (part && part.type === "text" && typeof part.text === "string") parts.push(part.text)
  }
  const first = request.messages?.[0]
  for (const part of first?.content ?? []) {
    if (part && part.type === "text" && typeof part.text === "string") parts.push(part.text)
  }
  return parts.join("\n")
}

/**
 * Approximate the fixed stable-prefix token count as characters / 4. Recorded,
 * never used as token-equivalence evidence, and explicitly not a tokenizer.
 */
export function estimateStablePrefixTokens(sequence) {
  const chars = stablePrefixText(sequence).length
  return {
    chars,
    estimatedTokens: Math.ceil(chars / CHARS_PER_TOKEN_APPROXIMATION),
    approximation: "ceil(chars / 4); not a tokenizer",
  }
}

/** Fail when the approximated stable prefix is below the requested minimum. */
export function assertStablePrefixMinimum(sequence, minimumStableTokens) {
  if (!Number.isFinite(minimumStableTokens)) {
    throw new Error(
      `minimumStableTokens must be a finite number, got ${JSON.stringify(minimumStableTokens)}`
    )
  }
  const estimate = estimateStablePrefixTokens(sequence)
  if (estimate.estimatedTokens < minimumStableTokens) {
    throw new Error(
      `stable prefix estimate ${estimate.estimatedTokens} tokens (chars/4 of ${estimate.chars} chars) ` +
        `is below required minimum ${minimumStableTokens}; increase stablePadTokens`
    )
  }
  return estimate
}

function firstTurn(runId, padText = "") {
  if (runId !== undefined) assertValidRunId(runId)
  const pad = padText ? ` ${padText}` : ""
  return {
    role: "user",
    content: [
      { type: "text", text: `${runId} ${BOOTSTRAP} ${STABLE_ALPHA}${pad}` },
      { type: "text", text: STABLE_BETA },
      { type: "text", text: STABLE_GAMMA },
    ],
  }
}

function continuationTurn(delta = STABLE_DELTA, epsilon = STABLE_EPSILON) {
  return {
    role: "user",
    content: [
      { type: "text", text: delta },
      { type: "text", text: epsilon },
    ],
  }
}

const ASSISTANT_REPLY = {
  role: "assistant",
  content: [{ type: "text", text: "synthetic assistant reply" }],
}
const TOOLCALL_READ = {
  role: "assistant",
  content: [{ type: "tool-call", id: "tc_read_1", name: "probe_read", input: { key: "alpha" } }],
}
const TOOLRESULT_READ = {
  role: "tool",
  content: [
    {
      type: "tool-result",
      id: "tc_read_1",
      name: "probe_read",
      result: { type: "text", value: "synthetic result alpha" },
    },
  ],
}
const TOOLCALL_WRITE = {
  role: "assistant",
  content: [
    {
      type: "tool-call",
      id: "tc_write_1",
      name: "probe_write",
      input: { key: "beta", value: "gamma" },
    },
  ],
}
const TOOLRESULT_WRITE = {
  role: "tool",
  content: [
    {
      type: "tool-result",
      id: "tc_write_1",
      name: "probe_write",
      result: { type: "text", value: "written" },
    },
  ],
}
const FRESH_TURN_2 = {
  role: "user",
  content: [{ type: "text", text: "fresh turn two instruction" }],
}
const FRESH_TURN_3 = {
  role: "user",
  content: [{ type: "text", text: "fresh turn three instruction" }],
}

// ---------------------------------------------------------------------------
// buildSequences({ runId, stablePadTokens })
// ---------------------------------------------------------------------------

/**
 * Build the five fixed synthetic sequences. Each sequence is an array of pure
 * requests `{ warmup, system, tools, board, messages }`; the first request of
 * every sequence is the warm-up (excluded from measured totals by `runTotals`),
 * and `messages` is the conversation WITHOUT the Board part.
 *
 * `stablePadTokens > 0` appends deterministic padding after the run-ID/bootstrap
 * so the fixed stable prefix can exceed a provider's cacheable minimum. Every
 * later request is a cumulative extension of the previous one; only the Board
 * (kept outside `messages`) changes on the board-* sequences.
 */
export function buildSequences({ runId, stablePadTokens = 0 } = {}) {
  assertValidRunId(runId)
  const padText = stablePaddingForTokens(stablePadTokens)
  const padMeta = { stablePadTokens, stablePadChars: padText.length }
  const ft = () => firstTurn(runId, padText)
  const sys = () => STABLE_SYSTEM.map((s) => ({ ...s }))
  const tools = () => TOOLS.map((t) => ({ ...t }))
  const req = (warmup, board, messages) => ({
    warmup,
    system: sys(),
    tools: tools(),
    board,
    messages,
    ...padMeta,
  })

  return {
    "no-board": [
      req(true, null, [ft()]),
      req(false, null, [ft(), ASSISTANT_REPLY, continuationTurn()]),
      req(false, null, [
        ft(),
        ASSISTANT_REPLY,
        continuationTurn(),
        TOOLCALL_READ,
        TOOLRESULT_READ,
        continuationTurn(STABLE_ZETA, STABLE_ETA),
      ]),
    ],
    "board-update": [
      req(true, BOARD_EMPTY, [ft()]),
      req(false, BOARD_OUTCOME_A, [ft()]),
      req(false, BOARD_OUTCOME_B, [ft()]),
    ],
    "board-remove": [
      req(true, BOARD_OUTCOME_A, [ft()]),
      req(false, BOARD_OUTCOME_A, [ft()]),
      req(false, BOARD_EMPTY, [ft()]),
    ],
    "tool-append": [
      req(true, BOARD_OUTCOME_A, [ft()]),
      req(false, BOARD_OUTCOME_A, [ft(), TOOLCALL_READ, TOOLRESULT_READ, continuationTurn()]),
      req(false, BOARD_OUTCOME_B, [
        ft(),
        TOOLCALL_READ,
        TOOLRESULT_READ,
        continuationTurn(),
        TOOLCALL_WRITE,
        TOOLRESULT_WRITE,
        continuationTurn(STABLE_ZETA, STABLE_ETA),
      ]),
    ],
    "fresh-turn": [
      req(true, BOARD_OUTCOME_A, [ft()]),
      req(false, BOARD_OUTCOME_A, [ft(), ASSISTANT_REPLY, FRESH_TURN_2]),
      req(false, null, [ft(), ASSISTANT_REPLY, FRESH_TURN_2, ASSISTANT_REPLY, FRESH_TURN_3]),
    ],
  }
}

// ---------------------------------------------------------------------------
// renderVariant(syntheticRequest, variant) — pure Board placement + manual hint
// ---------------------------------------------------------------------------

/**
 * Return `{ system, tools, messages }` for one synthetic request, with the Board
 * placed per variant and (variant C) the manual cache hint applied. Pure: no
 * `@opencode/ai` import, no I/O.
 *
 *   A — Board at the front (content index 0), host `auto`, no manual hint.
 *   B — Board at the tail, host `auto`, no manual hint.
 *   C — Board at the tail plus one manual hint on the last stable text part
 *       immediately before the Board (Gate 1 proved this survives the host).
 *
 * A `board: null` request is variant-independent (all three render identically),
 * which is exactly the no-Board control invariant (Gate 5).
 */
export function renderVariant(syntheticRequest, variant) {
  if (!VARIANTS.includes(variant)) throw new Error(`unknown variant ${JSON.stringify(variant)}`)
  const messages = syntheticRequest.messages.map((m) => ({
    role: m.role,
    content: (m.content || []).map((p) => ({ ...p })),
  }))

  if (syntheticRequest.board != null) {
    let lastUser = null
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        lastUser = messages[i]
        break
      }
    }
    if (lastUser) {
      const boardPart = { type: "text", text: syntheticRequest.board }
      if (variant === "A") lastUser.content.unshift(boardPart)
      else lastUser.content.push(boardPart)

      if (variant === "C") {
        // Last stable text part immediately before the Board.
        const boardIndex = lastUser.content.length - 1
        const stableIndex = boardIndex - 1
        if (stableIndex >= 0 && lastUser.content[stableIndex].type === "text") {
          lastUser.content[stableIndex].cache = { type: "ephemeral" }
        }
      }
    }
  }

  return {
    system: syntheticRequest.system.map((s) => ({ ...s })),
    tools: syntheticRequest.tools.map((t) => ({ ...t })),
    messages,
  }
}

// ---------------------------------------------------------------------------
// Structural normalization (run-ID -> placeholder, Board + cache removal)
// ---------------------------------------------------------------------------

function isBoardPartValue(item) {
  return (
    item &&
    typeof item === "object" &&
    item.type === "text" &&
    typeof item.text === "string" &&
    item.text.startsWith(BOARD_SENTINEL)
  )
}

/**
 * Canonical normalized structure for C4's structural comparison: replace the
 * run-ID string with a placeholder, drop Board content parts, and drop every
 * `cache` / `cache_control` field. Works on both pure renders (`cache`) and wire
 * bodies (`cache_control`), so A/B/C structures become byte-identical where only
 * the intended Board placement/content and cache-field differences existed.
 */
export function normalizeStructure(value, runId) {
  if (typeof value === "string") return value.split(runId).join(RUN_ID_PLACEHOLDER)
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      if (isBoardPartValue(item)) continue
      out.push(normalizeStructure(item, runId))
    }
    return out
  }
  if (value && typeof value === "object") {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      if (key === "cache" || key === "cache_control") continue
      out[key] = normalizeStructure(val, runId)
    }
    return out
  }
  return value
}

// ---------------------------------------------------------------------------
// Board/hint inspection helpers (shared by --dry-run and --wire-check)
// ---------------------------------------------------------------------------

function hintOn(part) {
  if (!part || typeof part !== "object") return false
  const h = part.cache ?? part.cache_control
  return Boolean(h && (h.type === "ephemeral" || h.type === "persistent"))
}

function locateBoardInContent(content) {
  if (!Array.isArray(content)) return null
  for (let ci = 0; ci < content.length; ci++) {
    const part = content[ci]
    if (
      part &&
      part.type === "text" &&
      typeof part.text === "string" &&
      part.text.startsWith(BOARD_SENTINEL)
    ) {
      return {
        contentIndex: ci,
        totalBlocks: content.length,
        isFirst: ci === 0,
        isLast: ci === content.length - 1,
        board: part,
        previous: ci > 0 ? content[ci - 1] : null,
      }
    }
  }
  return null
}

function lastUserContent(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === "user") return messages[i].content
  }
  return null
}

// ---------------------------------------------------------------------------
// AI runtime verification (R1)
// ---------------------------------------------------------------------------

function parseSemver(text) {
  const match = String(text ?? "").match(/(\d+)\.(\d+)\.(\d+)/)
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null
}

let memoizedAiRuntime = null

/**
 * Assert the installed `@opencode/ai` is exactly 2.4.5 with the recorded SRI and
 * that the locally installed `opencode` host reports the same version. Memoized
 * per process so repeated replays do not spawn `opencode --version` again.
 */
export function verifyAiRuntime({
  force = false,
  aiRuntimeDir = AI_RUNTIME_DIR,
  expectedVersion = EXPECTED_AI_VERSION,
  expectedIntegrity = EXPECTED_AI_INTEGRITY,
  hostVersion = undefined,
} = {}) {
  // Only the default host-probed call is memoized. Injected overrides (used by
  // the guard tests) must never be cached, or they could clobber the real record.
  const useMemo =
    aiRuntimeDir === AI_RUNTIME_DIR &&
    hostVersion === undefined &&
    expectedVersion === EXPECTED_AI_VERSION &&
    expectedIntegrity === EXPECTED_AI_INTEGRITY
  if (useMemo && memoizedAiRuntime && !force) return memoizedAiRuntime

  const pkgPath = join(aiRuntimeDir, "package.json")
  const lockPath = join(aiRuntimeDir, "..", "..", ".package-lock.json")

  if (!existsSync(pkgPath)) {
    throw new Error(
      `@opencode/ai not found at ${aiRuntimeDir}; run the README one-time npm pack/install step`
    )
  }
  const version = JSON.parse(readFileSync(pkgPath, "utf8")).version

  let integrity = null
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"))
    integrity = lock.packages?.["node_modules/@opencode/ai"]?.integrity ?? null
  }

  let hostRaw
  if (hostVersion !== undefined) {
    // Deterministic override for tests: skip spawning the host binary.
    hostRaw = String(hostVersion).trim()
  } else {
    try {
      hostRaw = execFileSync("opencode", ["--version"], {
        timeout: HOST_VERSION_TIMEOUT_MS,
        encoding: "utf8",
      }).trim()
    } catch (err) {
      throw new Error(
        `cannot determine the installed opencode host version via \`opencode --version\`: ${err?.message ?? err}`
      )
    }
  }
  const hostSemver = parseSemver(hostRaw)
  if (!hostSemver) {
    throw new Error(
      `could not parse a semver from \`opencode --version\` output: ${JSON.stringify(hostRaw)}`
    )
  }

  const result = {
    path: aiRuntimeDir,
    expectedVersion,
    actualVersion: version,
    versionMatches: version === expectedVersion,
    expectedIntegrity,
    actualIntegrity: integrity,
    integrityMatches: integrity === expectedIntegrity,
    hostVersion: hostRaw,
    hostSemver,
    hostVersionMatches: hostSemver === version,
  }
  if (!result.versionMatches) {
    throw new Error(`@opencode/ai version mismatch: expected ${expectedVersion}, got ${version}`)
  }
  if (!result.integrityMatches) {
    throw new Error(
      `@opencode/ai integrity mismatch: expected ${expectedIntegrity}, got ${integrity}`
    )
  }
  if (!result.hostVersionMatches) {
    throw new Error(
      `opencode host version ${hostSemver} does not match @opencode/ai ${version}; replays must use the installed host's own adapter`
    )
  }

  if (useMemo) memoizedAiRuntime = result
  return result
}

// ---------------------------------------------------------------------------
// Gate 1 evidence guard (Variant C)
// ---------------------------------------------------------------------------

/**
 * Fail-closed check that the manual-hint Variant C has Gate 1 field-transport
 * evidence: the hint survived (`stripped === false`, hinted carries
 * cache_control) and the control did not, for the same AI package version.
 */
export function assertGate1Passed(path = DEFAULT_GATE1_RESULT_PATH, aiRuntime) {
  const runtime = aiRuntime ?? verifyAiRuntime()
  if (!existsSync(path)) {
    throw new Error(`Variant C replay requires Gate 1 evidence at ${path}; run Gate 1 first`)
  }
  let result
  try {
    result = JSON.parse(readFileSync(path, "utf8"))
  } catch (err) {
    throw new Error(`Gate 1 evidence at ${path} is unreadable: ${err?.message ?? err}`)
  }

  const failures = []
  if (result?.ok !== true) failures.push("ok must be true")
  if (result?.stripped !== false) failures.push("stripped must be false")
  if (result?.hinted?.cacheControlFound !== true)
    failures.push("hinted.cacheControlFound must be true")
  if (result?.control?.cacheControlFound !== false)
    failures.push("control.cacheControlFound must be false")
  const gateAiVersion = result?.aiPackage?.version
  if (gateAiVersion !== runtime.actualVersion) {
    failures.push(
      `aiPackage.version (${gateAiVersion}) must match @opencode/ai (${runtime.actualVersion})`
    )
  }
  if (failures.length > 0) {
    throw new Error(`Gate 1 evidence does not authorize Variant C: ${failures.join("; ")}`)
  }
  return result
}

// ---------------------------------------------------------------------------
// Budget guard and capture helpers
// ---------------------------------------------------------------------------

function baseHostname(baseURL) {
  try {
    return new URL(baseURL).hostname
  } catch {
    return ""
  }
}

export function isLoopbackHost(hostname) {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  )
}

/**
 * R5: refuse unless authorized and under the request budget. Fail closed: unless
 * `allowRemote` is exactly true, a parseable loopback `baseURL` is required (a
 * missing/unparseable value must never fall through to a provider default).
 */
export function assertBudgetAllowed(budget, requestCount, baseURL) {
  if (!budget || budget.authorized !== true) {
    throw new Error("replay refused: budget.authorized is not true")
  }
  if (!Number.isFinite(budget.maxRequests) || budget.maxRequests < requestCount) {
    throw new Error(
      `replay refused: budget.maxRequests (${budget.maxRequests}) < request count (${requestCount})`
    )
  }
  if (budget.allowRemote !== true) {
    const hostname = baseHostname(baseURL)
    if (!hostname || !isLoopbackHost(hostname)) {
      throw new Error(
        `replay refused: ${
          hostname ? `remote baseURL host ${hostname}` : "missing/unparseable baseURL"
        } requires budget.allowRemote === true`
      )
    }
  }
}

function bodyToString(body) {
  if (body === undefined || body === null) return null
  if (typeof body === "string") return body
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body).toString("utf8")
  return JSON.stringify(body)
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex")
}

/**
 * Merge Anthropic streaming usage from every SSE `data:` frame. Anthropic sends
 * input/cache usage on `message_start` as `message.usage` and the authoritative
 * final totals on `message_delta` as top-level `usage`; each frame is merged
 * right-biased (`message.usage ?? usage`) so later frames override earlier keys
 * while native field names are preserved.
 */
export function parseAnthropicStreamUsage(ssetext) {
  const usage = {}
  if (typeof ssetext !== "string") return usage
  for (const line of ssetext.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const jsonText = line.slice(5).trim()
    if (!jsonText) continue
    let obj
    try {
      obj = JSON.parse(jsonText)
    } catch {
      continue
    }
    if (!obj || typeof obj !== "object") continue
    const frameUsage = obj.message?.usage ?? obj.usage
    if (!frameUsage || typeof frameUsage !== "object") continue
    for (const [key, value] of Object.entries(frameUsage)) {
      if (typeof value === "number") usage[key] = value
    }
  }
  return usage
}

// ---------------------------------------------------------------------------
// Token equivalence and run records (R6; consumed by Task 4)
// ---------------------------------------------------------------------------

const UNVERIFIED_TOKEN_EQUIVALENCE = Object.freeze({
  verified: false,
  method: null,
  calibration: null,
})

function normalizeTokenEquivalence(tokenEquivalence) {
  if (tokenEquivalence === undefined || tokenEquivalence === null) {
    return { ...UNVERIFIED_TOKEN_EQUIVALENCE }
  }
  return {
    verified: tokenEquivalence.verified === true,
    method: tokenEquivalence.method ?? null,
    calibration: tokenEquivalence.calibration ?? null,
  }
}

/** Whether a token-equivalence record proves equal input-token counts. */
export function isTokenEquivalenceVerified(tokenEquivalence) {
  if (!tokenEquivalence || tokenEquivalence.verified !== true) return false
  if (typeof tokenEquivalence.method === "string" && tokenEquivalence.method.length > 0) return true
  if (tokenEquivalence.calibration && tokenEquivalence.calibration.equalInputTokens === true)
    return true
  return false
}

/** Build a run record in `analyze.mjs`'s documented shape. */
export function makeRunRecord({
  arm,
  sequence,
  id,
  requests,
  prices,
  wholeRunCost = null,
  tokenEquivalence,
}) {
  const measured = runTotals(requests, prices)
  const equivalence = normalizeTokenEquivalence(tokenEquivalence)
  if (equivalence.verified && !isTokenEquivalenceVerified(equivalence)) {
    throw new Error(
      "makeRunRecord: verified tokenEquivalence requires a non-empty method or a calibration result with equalInputTokens === true"
    )
  }
  return {
    arm,
    sequence,
    id,
    measured,
    wholeRunCost,
    pairsWith: null,
    cacheReadTokens: measured.cacheReadTokens,
    tokenEquivalence: equivalence,
  }
}

/**
 * Pair a candidate run to a same-sequence Variant-A baseline run. Both records
 * must carry verified token equivalence unless `allowUnverifiedPair` (explicit
 * simulation only) is set; an unverified pair is never treated as verified.
 */
export function pairRuns(candidateRun, baselineRun, { allowUnverifiedPair = false } = {}) {
  if (!baselineRun || baselineRun.arm !== "A") {
    throw new Error(`pairRuns: baseline run must have arm "A", got ${baselineRun?.arm}`)
  }
  if (baselineRun.sequence !== candidateRun.sequence) {
    throw new Error(
      `pairRuns: sequence mismatch (${candidateRun.sequence} vs ${baselineRun.sequence})`
    )
  }
  if (allowUnverifiedPair !== true) {
    if (!isTokenEquivalenceVerified(candidateRun.tokenEquivalence)) {
      throw new Error("pairRuns: candidate run token equivalence is not verified")
    }
    if (!isTokenEquivalenceVerified(baselineRun.tokenEquivalence)) {
      throw new Error("pairRuns: baseline run token equivalence is not verified")
    }
  }
  return { ...candidateRun, pairsWith: baselineRun.id }
}

// ---------------------------------------------------------------------------
// replayVariant({ variant, sequence, provider, model, budget, minimumStableTokens })
// ---------------------------------------------------------------------------

function toAiMessages(AI, Message, messages) {
  return messages.map((m) => {
    if (m.role === "user") return Message.user(m.content)
    if (m.role === "assistant") return Message.assistant(m.content)
    if (m.role === "tool") return Message.tool(m.content[0])
    throw new Error(`unknown synthetic role ${JSON.stringify(m.role)}`)
  })
}

/**
 * Replay one variant over a synthetic request sequence through the public AI
 * path: `AI.make({ fetch })` -> `anthropicCompatible({...}).model()` ->
 * `client.stream(input)`. Sends are made only with `client.stream`; never
 * `client.request`, never POSTing hook-level JSON.
 *
 * Returns `{ requests, wireBodies, wireHashes, wireRecords, requestHostnames,
 * stablePrefix }`. Each request is `{ warmup, ttftMs, usage, rawUsage }` (usage
 * via `normalizeUsage` over merged native response usage); each wire body is the
 * captured Anthropic request JSON string and each wire hash its SHA-256 hex.
 */
export async function replayVariant({
  variant,
  sequence,
  provider,
  model,
  budget,
  minimumStableTokens,
  gate1EvidencePath,
}) {
  if (!VARIANTS.includes(variant)) throw new Error(`unknown variant ${JSON.stringify(variant)}`)
  if (!Array.isArray(sequence) || sequence.length === 0) {
    throw new Error("replayVariant: sequence must be a non-empty array")
  }
  const requestCount = sequence.length
  assertBudgetAllowed(budget, requestCount, provider?.baseURL)

  const aiRuntime = verifyAiRuntime()
  if (variant === "C") assertGate1Passed(gate1EvidencePath, aiRuntime)
  const stablePrefix = estimateStablePrefixTokens(sequence)
  if (minimumStableTokens !== undefined) assertStablePrefixMinimum(sequence, minimumStableTokens)

  const pkg = AI_RUNTIME_DIR
  const { AI, Message } = await import(pathToFileURL(join(pkg, "dist", "index.js")).href)
  const { anthropicCompatible } = await import(
    pathToFileURL(join(pkg, "dist", "providers", "anthropic-compatible.js")).href
  )

  const realFetch = globalThis.fetch.bind(globalThis)
  const allRecords = []
  const postRecords = []
  const capturingFetch = async (input, init) => {
    const url =
      input instanceof URL ? input.href : typeof input === "string" ? input : (input?.url ?? "")
    const method =
      (init && init.method) || (input && !(input instanceof URL) && input.method) || "GET"
    let hostname = null
    try {
      hostname = new URL(url).hostname
    } catch {
      /* stays null -> fail closed below */
    }
    // Defense in depth: the request URL, not just the configured baseURL, must be
    // loopback unless the authorized budget explicitly allows remote traffic.
    if (budget.allowRemote !== true && !(hostname && isLoopbackHost(hostname))) {
      throw new Error(
        `replay refused: outbound request to non-loopback host ${hostname ?? "<unparseable>"} requires budget.allowRemote === true`
      )
    }

    const requestBody = init && init.body !== undefined ? bodyToString(init.body) : null
    const response = await realFetch(input, init)

    // Synchronously tee the body, then start reading the clone WITHOUT awaiting
    // it so the original response is returned immediately and TTFT/streaming is
    // unaffected. Usage is awaited only after the stream loop for this request.
    let usagePromise = Promise.resolve({})
    if (method === "POST") {
      try {
        const clone = response.clone()
        usagePromise = clone
          .text()
          .then((text) => parseAnthropicStreamUsage(text))
          .catch(() => ({}))
      } catch {
        /* clone unavailable — usage stays empty */
      }
    }

    const record = {
      url,
      method,
      hostname,
      requestBody,
      usagePromise,
      sha256: method === "POST" && typeof requestBody === "string" ? sha256Hex(requestBody) : null,
    }
    allRecords.push(record)
    if (method === "POST") postRecords.push(record)
    return response
  }

  const client = AI.make({ fetch: capturingFetch })
  try {
    const modelObj = anthropicCompatible({
      provider: provider?.provider ?? PROVIDER_ID,
      baseURL: provider.baseURL,
      apiKey: provider.apiKey,
    }).model(model)

    const requests = []
    for (const syntheticRequest of sequence) {
      const rendered = renderVariant(syntheticRequest, variant)
      const input = {
        model: modelObj,
        system: rendered.system,
        tools: rendered.tools,
        messages: toAiMessages(AI, Message, rendered.messages),
        maxTokens: 256,
        temperature: 0,
      }

      const postStart = postRecords.length
      const started = Date.now()
      let firstTokenAt = null
      for await (const event of client.stream(input)) {
        if (firstTokenAt === null && (event.type === "text-start" || event.type === "text-delta")) {
          firstTokenAt = Date.now()
        }
      }

      // Exactly one POST per `client.stream` step; a hidden GET/retry would
      // silently misalign usage, so fail closed instead of indexing loosely.
      const newPosts = postRecords.slice(postStart)
      if (newPosts.length !== 1) {
        throw new Error(
          `replay expected exactly one POST per step (step ${requests.length}), observed ${newPosts.length}`
        )
      }
      const record = newPosts[0]
      const rawUsage = (await record.usagePromise) ?? {}
      requests.push({
        warmup: syntheticRequest.warmup === true,
        ttftMs: firstTokenAt === null ? null : firstTokenAt - started,
        usage: normalizeUsage(rawUsage, AI_PROTOCOL),
        rawUsage,
      })
    }

    const posted = postRecords.filter((r) => typeof r.requestBody === "string")
    return {
      requests,
      wireBodies: posted.map((r) => r.requestBody),
      wireHashes: posted.map((r) => r.sha256),
      wireRecords: posted.map((r) => ({
        method: r.method,
        url: r.url,
        hostname: r.hostname,
        sha256: r.sha256,
      })),
      requestHostnames: allRecords.map((r) => r.hostname),
      stablePrefix,
      aiRuntime,
    }
  } finally {
    await client.dispose()
  }
}

// ---------------------------------------------------------------------------
// --dry-run (pure; no host process, no HTTP)
// ---------------------------------------------------------------------------

function firstStableTextPart(syntheticRequest) {
  const messages = syntheticRequest.messages
  if (!Array.isArray(messages)) return null
  const first = messages[0]
  const part =
    first && first.role === "user" && Array.isArray(first.content) ? first.content[0] : null
  return part && part.type === "text" ? part : null
}

function assert(condition, message) {
  if (!condition) throw new Error(`replay assertion failed: ${message}`)
}

async function runDryRun() {
  const sequences = {}
  const runIds = {}
  const rendered = {}
  const normalized = {}

  const runId = makeRunId("dry", "all", "0")
  const built = buildSequences({ runId })
  for (const name of SEQUENCE_NAMES) {
    sequences[name] = built[name]
    runIds[name] = runId
    assert(
      sequences[name].length === DECLARED_REQUEST_COUNTS[name],
      `${name}: expected ${DECLARED_REQUEST_COUNTS[name]} requests, got ${sequences[name].length}`
    )
  }

  // Warm-up marking: exactly one warm-up, the first request; measured excludes it.
  for (const name of SEQUENCE_NAMES) {
    const seq = sequences[name]
    const runId = runIds[name]
    assert(seq[0].warmup === true, `${name}: first request must be the warm-up`)
    for (let i = 1; i < seq.length; i++) {
      assert(seq[i].warmup !== true, `${name}[${i}]: only the first request may be warm-up`)
    }
    const warmupCount = seq.filter((r) => r.warmup === true).length
    const measuredCount = seq.length - warmupCount
    assert(measuredCount > 0, `${name}: must have at least one measured request`)

    for (const syntheticRequest of seq) {
      const part = firstStableTextPart(syntheticRequest)
      assert(part != null, `${name}: missing first stable text part`)
      assert(
        part.text.startsWith(`${runId} ${BOOTSTRAP}`),
        `${name}: run-ID must sit at the start of the first stable text part before the bootstrap`
      )
    }

    // Every later request must be a cumulative extension of the previous one.
    for (let i = 1; i < seq.length; i++) {
      const previous = seq[i - 1].messages
      const current = seq[i].messages
      assert(
        current.length >= previous.length,
        `${name}[${i}]: must extend, not truncate, the previous request`
      )
      for (let j = 0; j < previous.length; j++) {
        assert(
          JSON.stringify(previous[j]) === JSON.stringify(current[j]),
          `${name}[${i}]: message ${j} diverges from the previous request`
        )
      }
    }
    // These two sequences exist specifically to exercise appended content.
    if (name === "no-board" || name === "tool-append") {
      for (let i = 1; i < seq.length; i++) {
        assert(
          seq[i].messages.length > seq[i - 1].messages.length,
          `${name}[${i}]: must append distinct content`
        )
      }
    }
  }

  // Variant rendering + Board placement + C hint position.
  for (const name of SEQUENCE_NAMES) {
    const seq = sequences[name]
    rendered[name] = {}
    for (const variant of VARIANTS) {
      rendered[name][variant] = seq.map((sreq) => renderVariant(sreq, variant))
    }

    if (name === "no-board") {
      // No-Board control: every request is variant-independent (Board is always
      // absent), so A/B/C renders are byte-identical before normalization.
      for (let i = 0; i < seq.length; i++) {
        assert(
          JSON.stringify(rendered[name]["A"][i]) === JSON.stringify(rendered[name]["B"][i]) &&
            JSON.stringify(rendered[name]["A"][i]) === JSON.stringify(rendered[name]["C"][i]),
          `${name}[${i}]: no-Board control must be identical across variants`
        )
      }
      continue
    }

    // Board placement is a static property; assert it on every board-bearing
    // request (the no-board request of `fresh-turn` carries no Board and is
    // covered by the normalization equality check below).
    for (let i = 0; i < seq.length; i++) {
      if (seq[i].board == null) continue
      const boardA = locateBoardInContent(lastUserContent(rendered[name]["A"][i].messages))
      const boardB = locateBoardInContent(lastUserContent(rendered[name]["B"][i].messages))
      const boardC = locateBoardInContent(lastUserContent(rendered[name]["C"][i].messages))

      assert(
        boardA && boardA.isFirst,
        `${name}[${i}]: variant A must place the Board at the front (index 0)`
      )
      assert(boardB && boardB.isLast, `${name}[${i}]: variant B must place the Board at the tail`)
      assert(boardC && boardC.isLast, `${name}[${i}]: variant C must place the Board at the tail`)
      assert(!hintOn(boardB.previous), `${name}[${i}]: variant B stable block must carry no hint`)
      assert(
        hintOn(boardC.previous),
        `${name}[${i}]: variant C must hint the stable block before the Board`
      )
      assert(!hintOn(boardC.board), `${name}[${i}]: variant C must never hint the Board itself`)
    }
  }

  // Per-variant normalization must be equal across A/B/C for EVERY request.
  for (const name of SEQUENCE_NAMES) {
    const runId = runIds[name]
    normalized[name] = {}
    for (const variant of VARIANTS) {
      normalized[name][variant] = rendered[name][variant].map((render) =>
        render.messages.map((m) =>
          JSON.stringify(normalizeStructure({ role: m.role, content: m.content }, runId))
        )
      )
    }
    assert(
      JSON.stringify(normalized[name]["A"]) === JSON.stringify(normalized[name]["B"]) &&
        JSON.stringify(normalized[name]["A"]) === JSON.stringify(normalized[name]["C"]),
      `${name}: normalized structures must be identical across A/B/C for every request`
    )
  }

  // Stable-prefix estimate (documented approximation, never token equivalence).
  const stablePrefix = estimateStablePrefixTokens(sequences["board-update"])
  assert(stablePrefix.estimatedTokens > 0, "stable prefix estimate must be positive")

  // Pairing helper (R6): both runs carry a verified calibration-equivalent record.
  const verified = {
    verified: true,
    method: "synthetic-calibration",
    calibration: { equalInputTokens: true, inputTokens: 1000, source: "dry-run" },
  }
  const pricesA = { input: 1, cacheRead: 0.25, cacheWrite: 1.25, output: 15 }
  const baseline = makeRunRecord({
    arm: "A",
    sequence: "board-update",
    id: "A|board-update|0",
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
    prices: pricesA,
    wholeRunCost: 12,
    tokenEquivalence: verified,
  })
  const candidate = makeRunRecord({
    arm: "B",
    sequence: "board-update",
    id: "B|board-update|0",
    requests: [
      {
        warmup: false,
        ttftMs: 105,
        usage: {
          uncachedInputTokens: 700,
          outputTokens: 100,
          cacheReadTokens: 300,
          cacheWriteTokens: 0,
        },
      },
    ],
    prices: pricesA,
    wholeRunCost: 11,
    tokenEquivalence: verified,
  })
  const paired = pairRuns(candidate, baseline)
  assert(paired.pairsWith === baseline.id, "pairRuns must set pairsWith to the baseline id")
  assert(baseline.arm === "A", "pairRuns baseline must be arm A")
  assert(
    paired.sequence === baseline.sequence,
    "pairRuns baseline sequence must equal candidate sequence"
  )
  let threw = false
  try {
    pairRuns(candidate, { ...baseline, arm: "B" })
  } catch {
    threw = true
  }
  assert(threw, "pairRuns must reject a non-A baseline")

  return {
    mode: "dry-run",
    ok: true,
    runId: { width: RUN_ID_WIDTH, alphabet: RUN_ID_ALPHABET },
    declaredRequestCounts: DECLARED_REQUEST_COUNTS,
    warmupsExcluded: true,
    cumulativeExtensions: true,
    boardPlacement: { A: "front", B: "tail", C: "tail" },
    manualHint: { on: "stable block before Board", off: "Board itself" },
    normalizationEqual: true,
    stablePrefix,
    pairing: { baselineArm: "A", sequenceEqual: true, requiresVerifiedTokenEquivalence: true },
    tokenEquivalence: { verified: false, method: null },
  }
}

// ---------------------------------------------------------------------------
// --wire-check (local loopback; no external network)
// ---------------------------------------------------------------------------

async function runWireCheck() {
  const aiRuntime = verifyAiRuntime()
  const captureDir = join(CACHE_EXPERIMENTS_DIR, "replay-wire")
  mkdirSync(captureDir, { recursive: true })
  const loopback = await startLoopback({ captureDir })
  const baseURL = `${loopback.url}/v1`

  const bounce = {}
  const capturedHostnames = []
  let totalWireHashes = 0
  try {
    const sequencesChecked = ["board-update", "tool-append"]
    for (const name of sequencesChecked) {
      bounce[name] = {}
      for (const variant of VARIANTS) {
        const runId = makeRunId(variant, name, "0")
        const sequence = buildSequences({ runId })[name]
        const result = await replayVariant({
          variant,
          sequence,
          provider: { provider: PROVIDER_ID, baseURL, apiKey: API_KEY },
          model: MODEL_ID,
          budget: { authorized: true, maxRequests: sequence.length, allowRemote: false },
        })
        bounce[name][variant] = { runId, ...result }
        capturedHostnames.push(...result.requestHostnames)

        // Every measured request must carry numeric input and output usage
        // (loopback returns 0 input / 2 output; 0 is valid, undefined is not).
        for (const request of result.requests.filter((r) => r.warmup !== true)) {
          assert(
            Number.isFinite(request.usage.inputTokens),
            `${name} ${variant}: measured inputTokens must be numeric, got ${request.usage.inputTokens}`
          )
          assert(
            Number.isFinite(request.usage.outputTokens),
            `${name} ${variant}: measured outputTokens must be numeric, got ${request.usage.outputTokens}`
          )
        }

        // Raw request hashes must accompany every wire body.
        assert(
          result.wireHashes.length === result.wireBodies.length,
          `${name} ${variant}: every wire body must carry a hash`
        )
        for (const hash of result.wireHashes) {
          assert(
            /^[0-9a-f]{64}$/.test(hash),
            `${name} ${variant}: wire hash must be sha256 hex, got ${hash}`
          )
        }
        for (const record of result.wireRecords) {
          assert(
            record.hostname && isLoopbackHost(record.hostname),
            `${name} ${variant}: wire record hostname must be loopback, got ${record.hostname}`
          )
        }
        totalWireHashes += result.wireHashes.length
      }

      const lastBody = (variant) => {
        const bodies = bounce[name][variant].wireBodies
        return bodies.length ? bodies[bodies.length - 1] : null
      }

      // Board placement and manual-hint location on the wire (R3) and the
      // four-breakpoint attribution claim the README documents.
      for (const variant of VARIANTS) {
        const body = lastBody(variant)
        assert(body != null, `${name} ${variant}: missing wire body`)
        const parsed = JSON.parse(body)
        const content = lastUserContent(parsed.messages)
        const located = locateBoardInContent(content)
        assert(located != null, `${name} ${variant}: Board block not found on the wire`)

        if (variant === "A") {
          assert(located.isFirst, `${name} A: Board must be the first block`)
        } else {
          assert(located.isLast, `${name} ${variant}: Board must be the last block`)
          if (variant === "B") {
            assert(
              !hintOn(located.previous),
              `${name} B: stable block before Board must carry no cache_control`
            )
            // No manual hint: `auto` spends its fourth slot on the conversation
            // tail, which is the Board itself.
            assert(
              hintOn(located.board),
              `${name} B: auto must place the tail breakpoint on the Board`
            )
          } else {
            assert(
              hintOn(located.previous),
              `${name} C: stable block before Board must carry cache_control`
            )
            // The manual hint counts against the four-breakpoint budget, so the
            // auto tail slot is unavailable and the Board itself stays unhinted.
            assert(!hintOn(located.board), `${name} C: Board itself must carry no cache_control`)
          }
        }
      }

      // Normalized structure identical A/B/C after run-ID->placeholder + Board/cache removal.
      const sig = (variant) => {
        const bodies = bounce[name][variant].wireBodies
        const runId = bounce[name][variant].runId
        return bodies.map((body) => JSON.stringify(normalizeStructure(JSON.parse(body), runId)))
      }
      assert(
        JSON.stringify(sig("A")) === JSON.stringify(sig("B")) &&
          JSON.stringify(sig("A")) === JSON.stringify(sig("C")),
        `${name}: normalized wire structures must be identical across A/B/C`
      )
    }
  } finally {
    await loopback.close()
  }

  const totalWireBodies = Object.values(bounce).reduce(
    (sum, byVariant) =>
      sum + Object.values(byVariant).reduce((s, entry) => s + entry.wireBodies.length, 0),
    0
  )
  assert(
    totalWireBodies === 18,
    `expected 18 wire bodies (3 variants x 2 sequences x 3 requests), got ${totalWireBodies}`
  )
  assert(
    totalWireHashes === totalWireBodies,
    `expected one raw hash per wire body, got ${totalWireHashes}`
  )
  // The loopback captured every POST and the budget guard required allowRemote,
  // so no external network was touched. Assert hostnames explicitly rather than
  // inferring from the POST count.
  assert(
    loopback.requests.length === totalWireBodies,
    `loopback must receive every request (${loopback.requests.length} vs ${totalWireBodies})`
  )
  for (const hostname of capturedHostnames) {
    assert(
      hostname && isLoopbackHost(hostname),
      `every captured request must target loopback, saw ${hostname}`
    )
  }

  return {
    mode: "wire-check",
    ok: true,
    aiRuntime,
    sequencesChecked: ["board-update", "tool-append"],
    totalWireBodies,
    totalWireHashes,
    loopbackRequests: loopback.requests.length,
    usageChecked: true,
    externalNetwork: false,
    hostnamesAllLoopback: true,
    boardPlacement: { A: "front", B: "tail", C: "tail" },
    manualHint: {
      A: null,
      B: "auto tail breakpoint on the Board",
      C: "manual hint on stable block before Board (not the Board)",
    },
    normalizedStructureEqual: true,
    tokenEquivalence: { verified: false, method: null },
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = "usage: node scripts/cache-probe/replay.mjs [--dry-run|--wire-check]"

async function main() {
  const mode = process.argv[2]
  let summary
  if (mode === "--dry-run") summary = await runDryRun()
  else if (mode === "--wire-check") summary = await runWireCheck()
  else {
    console.error(USAGE)
    process.exit(1)
  }
  console.log(JSON.stringify(summary, null, 2))
  process.exit(summary.ok ? 0 : 1)
}

function isMainModule() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(entry).href
  } catch {
    return false
  }
}

// Only run the CLI when executed directly; importing the module is side-effect
// free so Task 4 can import `replayVariant` and the pure helpers.
if (isMainModule()) {
  main().catch((err) => {
    console.error(
      JSON.stringify({ ok: false, harnessFailure: true, error: err?.stack || String(err) }, null, 2)
    )
    process.exit(1)
  })
}

export { BOARD_SENTINEL, BOOTSTRAP, RUN_ID_PATTERN, DEFAULT_GATE1_RESULT_PATH, runDryRun }
