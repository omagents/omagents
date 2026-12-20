/**
 * LSP request contract differential tests.
 *
 * The declarative table in `packages/core/src/lsp/request-contract.js` is the
 * single source of the closed request union. Hosts use the shipped schema as
 * their native tool input schema, and the engine's table-driven `validateRequest`
 * is the runtime gate. This suite compiles the real shipped schema with AJV
 * (tests only, never runtime code) and requires the runtime verdict to equal the
 * schema verdict across a corpus that covers every action, every boundary, and
 * every nested object; the contract-kernel suite separately proves that the
 * shipped schema is derived from the same table without drift.
 *
 * The runtime has no separate "validation passed" signal, so the oracle is the
 * engine itself: `validateRequest` runs before the invocation-context check, so
 * `invalid_request` means "the validator rejected it" and `unauthorized` means
 * "the validator accepted it and the next gate refused the anonymous call".
 */

import assert from "node:assert/strict"
import { test } from "node:test"
import Ajv2020 from "ajv/dist/2020.js"

import { createLspEngine, loadLspRequestSchema, LSP_ACTIONS } from "../src/index.js"
import { createControl, fakeServer, makeTempDir } from "./fixtures/lsp/harness.js"

const FILE = "/work/project/src/a.ts"
const OTHER_FILE = "/work/project/src/b.ts"
const TOKEN = "A1b2C3d4E5f6G7h8"
const TOKEN_MAX = "a".repeat(256)
const TOKEN_UNDERSCORE = "A1b2C3d4E5f6G7_8"
const TRANSACTION = "0123456789abcdef0123456789abcdef"
const CODE_ACTION = "a".repeat(64)

const position = (line = 0, character = 0) => ({ line, character })
const range = (start = position(), end = position(0, 5)) => ({ start, end })
const options = (extra = {}) => ({ tabSize: 2, insertSpaces: true, ...extra })
const diagnosticItem = (extra = {}) => ({
  range: range(),
  message: "unused variable",
  severity: 2,
  code: "TS6133",
  source: "typescript",
  ...extra,
})

/**
 * Every entry is tagged with the verdict the closed schema must produce, so the
 * corpus cannot silently encode a wrong expectation: the schema itself is
 * checked against the tag before the runtime is compared to the schema.
 */
function corpus() {
  const entries = []
  const accept = (name, request) => entries.push({ name, schema: "accept", request })
  const reject = (name, request) => entries.push({ name, schema: "reject", request })

  // ---- request envelope -------------------------------------------------
  reject("envelope:null", null)
  reject("envelope:array", [])
  reject("envelope:string", "diagnostics")
  reject("envelope:number", 42)
  reject("envelope:missing action", { file: FILE })
  reject("envelope:non-string action", { action: 7, file: FILE })
  reject("envelope:unknown action", { action: "bogus", file: FILE })

  // ---- diagnostics ------------------------------------------------------
  accept("diagnostics:minimal", { action: "diagnostics", file: FILE })
  accept("diagnostics:cursor", { action: "diagnostics", file: FILE, cursor: TOKEN })
  accept("diagnostics:cursor max", { action: "diagnostics", file: FILE, cursor: TOKEN_MAX })
  reject("diagnostics:cursor too short", { action: "diagnostics", file: FILE, cursor: "A" })
  reject("diagnostics:cursor too long", {
    action: "diagnostics",
    file: FILE,
    cursor: "a".repeat(257),
  })
  reject("diagnostics:cursor alphabet", {
    action: "diagnostics",
    file: FILE,
    cursor: "A1b2C3d4E5f6G7.8",
  })
  reject("diagnostics:unknown top-level key", {
    action: "diagnostics",
    file: FILE,
    principal: { host: "pi" },
  })
  reject("diagnostics:unknown position key", { action: "diagnostics", file: FILE, line: 0 })
  reject("diagnostics:missing file", { action: "diagnostics" })
  reject("diagnostics:relative file", { action: "diagnostics", file: "src/a.ts" })
  reject("diagnostics:file too long", { action: "diagnostics", file: `/${"a".repeat(4096)}` })
  reject("diagnostics:file not a string", { action: "diagnostics", file: [FILE] })

  // ---- position actions -------------------------------------------------
  for (const action of ["definition", "type_definition", "implementation"]) {
    accept(`${action}:minimal`, { action, file: FILE, position: position() })
    accept(`${action}:cursor`, { action, file: FILE, position: position(), cursor: TOKEN })
    accept(`${action}:position bounds`, {
      action,
      file: FILE,
      position: position(10000000, 10000000),
    })
    reject(`${action}:missing position`, { action, file: FILE })
    reject(`${action}:position not an object`, { action, file: FILE, position: [0, 0] })
    reject(`${action}:position missing character`, { action, file: FILE, position: { line: 0 } })
    reject(`${action}:position missing line`, {
      action,
      file: FILE,
      position: { character: 0 },
    })
    reject(`${action}:position unknown key`, {
      action,
      file: FILE,
      position: { line: 0, character: 0, offset: 0 },
    })
    reject(`${action}:position negative line`, { action, file: FILE, position: position(-1, 0) })
    reject(`${action}:position fractional character`, {
      action,
      file: FILE,
      position: position(0, 1.5),
    })
    reject(`${action}:position over maximum`, {
      action,
      file: FILE,
      position: position(0, 10000001),
    })
    reject(`${action}:position non-numeric`, {
      action,
      file: FILE,
      position: position("0", 0),
    })
    reject(`${action}:relative file`, { action, file: "src/a.ts", position: position() })
    reject(`${action}:unknown top-level key`, {
      action,
      file: FILE,
      position: position(),
      range: range(),
    })
  }

  // ---- references -------------------------------------------------------
  accept("references:includeDeclaration true", {
    action: "references",
    file: FILE,
    position: position(),
    includeDeclaration: true,
  })
  accept("references:includeDeclaration false", {
    action: "references",
    file: FILE,
    position: position(),
    includeDeclaration: false,
  })
  accept("references:cursor", {
    action: "references",
    file: FILE,
    position: position(),
    includeDeclaration: true,
    cursor: TOKEN,
  })
  reject("references:missing includeDeclaration", {
    action: "references",
    file: FILE,
    position: position(),
  })
  reject("references:non-boolean includeDeclaration", {
    action: "references",
    file: FILE,
    position: position(),
    includeDeclaration: "true",
  })

  // ---- hover ------------------------------------------------------------
  accept("hover:minimal", { action: "hover", file: FILE, position: position() })
  reject("hover:unknown cursor", {
    action: "hover",
    file: FILE,
    position: position(),
    cursor: TOKEN,
  })
  reject("hover:missing position", { action: "hover", file: FILE })

  // ---- symbols ----------------------------------------------------------
  accept("symbols:file", { action: "symbols", file: FILE })
  accept("symbols:file and cursor", { action: "symbols", file: FILE, cursor: TOKEN })
  accept("symbols:query", { action: "symbols", query: "component" })
  accept("symbols:query maximum", { action: "symbols", query: "q".repeat(256) })
  reject("symbols:file and query", { action: "symbols", file: FILE, query: "component" })
  reject("symbols:neither", { action: "symbols" })
  reject("symbols:empty query", { action: "symbols", query: "" })
  reject("symbols:query too long", { action: "symbols", query: "q".repeat(257) })
  reject("symbols:non-string query", { action: "symbols", query: 7 })
  reject("symbols:relative file", { action: "symbols", file: "src/a.ts" })
  reject("symbols:unknown top-level key", { action: "symbols", file: FILE, position: position() })

  // ---- server selection -------------------------------------------------
  for (const action of ["status", "capabilities", "reload"]) {
    accept(`${action}:minimal`, { action })
    accept(`${action}:server`, { action, server: "fake" })
    accept(`${action}:server boundaries`, { action, server: "a1_-" })
    accept(`${action}:server maximum`, { action, server: `a${"b".repeat(31)}` })
    reject(`${action}:empty server`, { action, server: "" })
    reject(`${action}:uppercase server`, { action, server: "Fake" })
    reject(`${action}:server too long`, { action, server: `a${"b".repeat(32)}` })
    reject(`${action}:server alphabet`, { action, server: "fa.ke" })
    reject(`${action}:non-string server`, { action, server: 7 })
    reject(`${action}:unknown top-level key`, { action, server: "fake", file: FILE })
  }

  // ---- format -----------------------------------------------------------
  accept("format:preview", { action: "format", apply: false, file: FILE, options: options() })
  accept("format:preview range", {
    action: "format",
    apply: false,
    file: FILE,
    options: options(),
    range: range(),
  })
  accept("format:preview trim flags", {
    action: "format",
    apply: false,
    file: FILE,
    options: options({
      trimTrailingWhitespace: true,
      insertFinalNewline: false,
      trimFinalNewlines: true,
    }),
  })
  accept("format:tabSize minimum", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: 0, insertSpaces: false },
  })
  accept("format:tabSize maximum", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: 16, insertSpaces: true },
  })
  accept("format:apply", { action: "format", apply: true, applyToken: TOKEN })
  accept("format:apply token maximum", {
    action: "format",
    apply: true,
    applyToken: TOKEN_MAX,
  })
  accept("format:apply token alphabet", {
    action: "format",
    apply: true,
    applyToken: TOKEN_UNDERSCORE,
  })
  reject("format:missing apply", { action: "format", file: FILE, options: options() })
  reject("format:missing options", { action: "format", apply: false, file: FILE })
  reject("format:non-boolean apply", {
    action: "format",
    apply: "false",
    file: FILE,
    options: options(),
  })
  reject("format:tabSize too large", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: 17, insertSpaces: true },
  })
  reject("format:tabSize negative", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: -1, insertSpaces: true },
  })
  reject("format:tabSize fractional", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: 1.5, insertSpaces: true },
  })
  reject("format:missing insertSpaces", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: 2 },
  })
  reject("format:non-boolean insertSpaces", {
    action: "format",
    apply: false,
    file: FILE,
    options: { tabSize: 2, insertSpaces: "true" },
  })
  reject("format:unknown options key", {
    action: "format",
    apply: false,
    file: FILE,
    options: options({ cursor: TOKEN }),
  })
  reject("format:non-boolean trim flag", {
    action: "format",
    apply: false,
    file: FILE,
    options: options({ trimTrailingWhitespace: "yes" }),
  })
  reject("format:range unknown key", {
    action: "format",
    apply: false,
    file: FILE,
    options: options(),
    range: { ...range(), cursor: TOKEN },
  })
  reject("format:range start unknown key", {
    action: "format",
    apply: false,
    file: FILE,
    options: options(),
    range: { start: { ...position(), offset: 0 }, end: position(0, 5) },
  })
  reject("format:range missing end", {
    action: "format",
    apply: false,
    file: FILE,
    options: options(),
    range: { start: position() },
  })
  reject("format:apply token too short", {
    action: "format",
    apply: true,
    applyToken: "A".repeat(15),
  })
  reject("format:apply token too long", {
    action: "format",
    apply: true,
    applyToken: "a".repeat(257),
  })
  reject("format:apply token non-alphabet character", {
    action: "format",
    apply: true,
    applyToken: "A1b2C3d4E5f6G7.8",
  })
  reject("format:apply token whitespace", {
    action: "format",
    apply: true,
    applyToken: "A1b2C3d4E5f6G7 8",
  })
  reject("format:apply with file", {
    action: "format",
    apply: true,
    applyToken: TOKEN,
    file: FILE,
  })
  reject("format:preview with token", {
    action: "format",
    apply: false,
    file: FILE,
    options: options(),
    applyToken: TOKEN,
  })

  // ---- rename -----------------------------------------------------------
  accept("rename:preview", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "x",
  })
  accept("rename:newName maximum", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "x".repeat(256),
  })
  accept("rename:newName multibyte", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "あ".repeat(85),
  })
  accept("rename:apply", { action: "rename", apply: true, applyToken: TOKEN })
  reject("rename:empty newName", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "",
  })
  reject("rename:newName too long", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "x".repeat(257),
  })
  reject("rename:newName newline", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "a\rb",
  })
  reject("rename:newName NUL", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
    newName: "a\u0000b",
  })
  reject("rename:missing newName", {
    action: "rename",
    apply: false,
    file: FILE,
    position: position(),
  })
  reject("rename:apply with file", {
    action: "rename",
    apply: true,
    applyToken: TOKEN,
    file: FILE,
  })
  reject("rename:apply token too long", {
    action: "rename",
    apply: true,
    applyToken: "a".repeat(257),
  })

  // ---- rename_file ------------------------------------------------------
  accept("rename_file:preview", {
    action: "rename_file",
    apply: false,
    source: FILE,
    destination: OTHER_FILE,
  })
  accept("rename_file:apply", { action: "rename_file", apply: true, applyToken: TOKEN })
  reject("rename_file:missing destination", { action: "rename_file", apply: false, source: FILE })
  reject("rename_file:relative source", {
    action: "rename_file",
    apply: false,
    source: "src/a.ts",
    destination: OTHER_FILE,
  })
  reject("rename_file:missing apply", {
    action: "rename_file",
    source: FILE,
    destination: OTHER_FILE,
  })
  reject("rename_file:apply with source", {
    action: "rename_file",
    apply: true,
    applyToken: TOKEN,
    source: FILE,
  })

  // ---- code_actions -----------------------------------------------------
  accept("code_actions:list", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
  })
  accept("code_actions:list empty diagnostics", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [],
  })
  accept("code_actions:list full diagnostic", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem()],
  })
  accept("code_actions:list numeric code", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ code: 6133, severity: 1, source: "typescript" })],
  })
  accept("code_actions:list 100 diagnostics", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: Array.from({ length: 100 }, (_value, index) =>
      diagnosticItem({ message: `m${index}` })
    ),
  })
  accept("code_actions:select", {
    action: "code_actions",
    operation: "select",
    file: FILE,
    range: range(),
    codeActionId: CODE_ACTION,
  })
  accept("code_actions:apply", { action: "code_actions", operation: "apply", applyToken: TOKEN })
  reject("code_actions:unknown operation", {
    action: "code_actions",
    operation: "bogus",
    file: FILE,
    range: range(),
  })
  reject("code_actions:missing operation", { action: "code_actions", file: FILE, range: range() })
  reject("code_actions:list missing range", {
    action: "code_actions",
    operation: "list",
    file: FILE,
  })
  reject("code_actions:101 diagnostics", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: Array.from({ length: 101 }, () => diagnosticItem()),
  })
  reject("code_actions:diagnostics not an array", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: diagnosticItem(),
  })
  reject("code_actions:diagnostic not an object", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: ["unused variable"],
  })
  reject("code_actions:diagnostic missing message", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [{ range: range() }],
  })
  reject("code_actions:diagnostic missing range", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [{ message: "unused variable" }],
  })
  reject("code_actions:diagnostic unknown key", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ data: { hint: "x" } })],
  })
  reject("code_actions:diagnostic range unknown key", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [
      diagnosticItem({ range: { start: { ...position(), offset: 0 }, end: position(0, 5) } }),
    ],
  })
  reject("code_actions:diagnostic severity zero", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ severity: 0 })],
  })
  reject("code_actions:diagnostic severity five", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ severity: 5 })],
  })
  reject("code_actions:diagnostic severity fractional", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ severity: 1.5 })],
  })
  reject("code_actions:diagnostic code boolean", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ code: true })],
  })
  reject("code_actions:diagnostic code too long", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ code: "c".repeat(129) })],
  })
  reject("code_actions:diagnostic source too long", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ source: "s".repeat(129) })],
  })
  reject("code_actions:diagnostic message too long", {
    action: "code_actions",
    operation: "list",
    file: FILE,
    range: range(),
    diagnostics: [diagnosticItem({ message: "m".repeat(4097) })],
  })
  reject("code_actions:select missing codeActionId", {
    action: "code_actions",
    operation: "select",
    file: FILE,
    range: range(),
  })
  reject("code_actions:select uppercase codeActionId", {
    action: "code_actions",
    operation: "select",
    file: FILE,
    range: range(),
    codeActionId: "A".repeat(64),
  })
  reject("code_actions:select codeActionId too short", {
    action: "code_actions",
    operation: "select",
    file: FILE,
    range: range(),
    codeActionId: "a".repeat(15),
  })
  reject("code_actions:select codeActionId too long", {
    action: "code_actions",
    operation: "select",
    file: FILE,
    range: range(),
    codeActionId: "a".repeat(257),
  })
  reject("code_actions:select non-hex codeActionId", {
    action: "code_actions",
    operation: "select",
    file: FILE,
    range: range(),
    codeActionId: "g".repeat(64),
  })
  reject("code_actions:apply with file", {
    action: "code_actions",
    operation: "apply",
    applyToken: TOKEN,
    file: FILE,
  })
  reject("code_actions:apply token too short", {
    action: "code_actions",
    operation: "apply",
    applyToken: "A".repeat(15),
  })

  // ---- recovery ---------------------------------------------------------
  accept("recovery:inspect transactionId", {
    action: "recovery",
    decision: "inspect",
    transactionId: TRANSACTION,
  })
  accept("recovery:inspect applyToken", {
    action: "recovery",
    decision: "inspect",
    applyToken: TOKEN,
  })
  accept("recovery:accept", {
    action: "recovery",
    decision: "accept",
    transactionId: TRANSACTION,
  })
  accept("recovery:rollback", {
    action: "recovery",
    decision: "rollback",
    transactionId: TRANSACTION,
  })
  reject("recovery:inspect both", {
    action: "recovery",
    decision: "inspect",
    transactionId: TRANSACTION,
    applyToken: TOKEN,
  })
  reject("recovery:inspect neither", { action: "recovery", decision: "inspect" })
  reject("recovery:unknown decision", {
    action: "recovery",
    decision: "bogus",
    transactionId: TRANSACTION,
  })
  reject("recovery:missing decision", { action: "recovery", transactionId: TRANSACTION })
  reject("recovery:accept with applyToken", {
    action: "recovery",
    decision: "accept",
    transactionId: TRANSACTION,
    applyToken: TOKEN,
  })
  reject("recovery:accept missing transactionId", { action: "recovery", decision: "accept" })
  reject("recovery:inspect transactionId too short", {
    action: "recovery",
    decision: "inspect",
    transactionId: "0".repeat(15),
  })
  reject("recovery:inspect transactionId too long", {
    action: "recovery",
    decision: "inspect",
    transactionId: "0".repeat(65),
  })
  reject("recovery:inspect uppercase transactionId", {
    action: "recovery",
    decision: "inspect",
    transactionId: "A".repeat(32),
  })
  reject("recovery:inspect non-hex transactionId", {
    action: "recovery",
    decision: "inspect",
    transactionId: "z".repeat(32),
  })
  reject("recovery:inspect non-string transactionId", {
    action: "recovery",
    decision: "inspect",
    transactionId: 7,
  })
  reject("recovery:inspect short applyToken", {
    action: "recovery",
    decision: "inspect",
    applyToken: "A".repeat(15),
  })
  reject("recovery:inspect applyToken alphabet", {
    action: "recovery",
    decision: "inspect",
    applyToken: "A1b2C3d4E5f6G7.8",
  })
  reject("recovery:accept uppercase transactionId", {
    action: "recovery",
    decision: "accept",
    transactionId: "A".repeat(32),
  })
  reject("recovery:accept transactionId too long", {
    action: "recovery",
    decision: "rollback",
    transactionId: "0".repeat(65),
  })

  return entries
}

/**
 * Intentional, documented runtime hardening the closed schema cannot express.
 * Each entry must stay schema-valid and runtime-invalid; if the runtime ever
 * starts accepting one, this suite fails so the divergence is a deliberate
 * decision instead of silent drift.
 */
const HARDENING = [
  {
    name: "hardening:newName UTF-8 byte bound",
    request: {
      action: "rename",
      apply: false,
      file: FILE,
      position: position(),
      newName: "あ".repeat(86),
    },
    reason:
      "the schema bound is code units (maxLength 256); the runtime bounds UTF-8 bytes, which JSON Schema cannot express",
  },
  {
    name: "hardening:newName unpaired surrogate",
    request: {
      action: "rename",
      apply: false,
      file: FILE,
      position: position(),
      newName: "a\ud800b",
    },
    reason: "an unpaired surrogate is not exchangeable text; a JSON Schema pattern accepts it",
  },
  {
    name: "hardening:path NUL byte",
    request: { action: "diagnostics", file: "/work/project/a\u0000.ts" },
    reason:
      "a NUL byte can never name a native file; the shared absolutePath pattern does not exclude it",
  },
  {
    name: "hardening:rename_file identical paths",
    request: {
      action: "rename_file",
      apply: false,
      source: FILE,
      destination: FILE,
    },
    reason:
      "a source equal to its destination is a no-op rename; JSON Schema cannot compare two property values",
  },
]

function compileSchema() {
  const ajv = new Ajv2020({ strict: false, allErrors: true })
  return ajv.compile(loadLspRequestSchema())
}

function createDifferentialEngine(t) {
  const root = makeTempDir(t)
  const engine = createLspEngine({ root, servers: [fakeServer(root, createControl(root))] })
  t.after(() => engine.dispose())
  return engine
}

/**
 * `validateRequest` runs before the anonymous-invocation refusal, so the error
 * code identifies which gate refused the request.
 */
async function runtimeVerdict(engine, request) {
  const result = await engine.execute(request)
  if (result.ok === true) {
    throw new Error(
      `a request without an invocation context must never succeed: ${JSON.stringify(result)}`
    )
  }
  if (result.error.code === "invalid_request") return "reject"
  if (result.error.code === "unauthorized") return "accept"
  throw new Error(`unexpected pre-dispatch failure: ${JSON.stringify(result.error)}`)
}

test("the differential corpus covers every action with an accepted and a rejected example", () => {
  const validate = compileSchema()
  const entries = corpus()
  const names = new Set()
  const covered = new Map(LSP_ACTIONS.map((action) => [action, { accept: 0, reject: 0 }]))
  const mislabelled = []
  for (const entry of entries) {
    assert.equal(names.has(entry.name), false, `duplicate corpus entry name: ${entry.name}`)
    names.add(entry.name)
    const verdict = validate(entry.request) ? "accept" : "reject"
    if (verdict !== entry.schema)
      mislabelled.push(`${entry.name}: tagged ${entry.schema}, schema ${verdict}`)
    const action = entry.request?.action
    if (covered.has(action)) covered.get(action)[verdict] += 1
  }
  assert.deepEqual(mislabelled, [], "the corpus must agree with the compiled schema")
  const uncovered = [...covered.entries()]
    .filter(([, counts]) => counts.accept === 0 || counts.reject === 0)
    .map(([action, counts]) => `${action}: ${JSON.stringify(counts)}`)
  assert.deepEqual(uncovered, [], "every action needs both verdicts in the corpus")
  assert.ok(entries.length >= 100, `the corpus is too small: ${entries.length}`)
})

test("the runtime validator agrees with the compiled request schema over the corpus", async (t) => {
  const engine = createDifferentialEngine(t)
  const validate = compileSchema()
  const mismatches = []
  for (const entry of corpus()) {
    const expected = validate(entry.request) ? "accept" : "reject"
    const actual = await runtimeVerdict(engine, entry.request)
    if (expected !== actual) {
      mismatches.push(
        `${entry.name}: schema ${expected} (${JSON.stringify(validate.errors?.[0] ?? null)}), runtime ${actual} :: ${JSON.stringify(entry.request)}`
      )
    }
  }
  assert.deepEqual(mismatches, [], "the runtime validator drifted from lsp-request-v1.json")
})

test("documented runtime hardening stays stricter than the schema and is never relaxed silently", async (t) => {
  const engine = createDifferentialEngine(t)
  const validate = compileSchema()
  const drifted = []
  for (const entry of HARDENING) {
    assert.ok(entry.reason.length > 0, `${entry.name} needs a documented reason`)
    if (!validate(entry.request)) {
      drifted.push(`${entry.name}: the schema now rejects it, so the entry is obsolete`)
      continue
    }
    const actual = await runtimeVerdict(engine, entry.request)
    if (actual !== "reject") {
      drifted.push(`${entry.name}: the runtime now accepts it (${entry.reason})`)
    }
  }
  assert.deepEqual(drifted, [], "documented hardening entries must remain runtime-invalid")
})
