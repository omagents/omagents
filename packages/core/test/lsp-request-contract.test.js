import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import Ajv2020 from "ajv/dist/2020.js"

import { createLspEngine } from "../src/index.js"
import { deriveLspRequestSchema, validateLspRequest } from "../src/lsp/request-contract.js"
import { createControl, fakeServer, makeTempDir } from "./fixtures/lsp/harness.js"

const FILE = "/work/project/src/a.ts"
const TOKEN = "A1b2C3d4E5f6G7h8"
const TRANSACTION = "0123456789abcdef0123456789abcdef"
const POSITION = { line: 0, character: 0 }
const RANGE = { start: POSITION, end: { line: 0, character: 5 } }
const FORMAT_OPTIONS = { tabSize: 2, insertSpaces: true }

function shippedSchema() {
  return JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../schemas/lsp-request-v1.json"), "utf8")
  )
}

function createEngine(t) {
  const root = makeTempDir(t)
  const engine = createLspEngine({ root, servers: [fakeServer(root, createControl(root))] })
  t.after(() => engine.dispose())
  return engine
}

test("the request schema derived from the contract table exactly matches the shipped schema", () => {
  assert.deepEqual(deriveLspRequestSchema(), shippedSchema())
})

test("AJV gives the derived and shipped schemas identical verdicts at contract boundaries", () => {
  const derived = new Ajv2020({ strict: false, allErrors: true }).compile(deriveLspRequestSchema())
  const shipped = new Ajv2020({ strict: false, allErrors: true }).compile(shippedSchema())
  const cases = [
    {
      name: "closed nested diagnostic",
      request: {
        action: "code_actions",
        operation: "list",
        file: FILE,
        range: RANGE,
        diagnostics: [{ range: RANGE, message: "unused", code: 6133 }],
      },
      accepted: true,
    },
    {
      name: "nested unknown field",
      request: {
        action: "code_actions",
        operation: "list",
        file: FILE,
        range: RANGE,
        diagnostics: [{ range: RANGE, message: "unused", data: {} }],
      },
      accepted: false,
    },
    {
      name: "exclusive symbols selector",
      request: { action: "symbols", file: FILE, query: "component" },
      accepted: false,
    },
    {
      name: "apply branch excludes preview fields",
      request: { action: "rename", apply: true, applyToken: TOKEN, file: FILE },
      accepted: false,
    },
    {
      name: "recovery inspect selector",
      request: { action: "recovery", decision: "inspect", transactionId: TRANSACTION },
      accepted: true,
    },
  ]

  for (const entry of cases) {
    assert.equal(derived(entry.request), entry.accepted, `derived schema: ${entry.name}`)
    assert.equal(shipped(entry.request), entry.accepted, `shipped schema: ${entry.name}`)
  }
})

test("the LSP engine delegates failures with the contract code, message, and precedence", async (t) => {
  const engine = createEngine(t)
  const cases = [
    {
      name: "top-level unknown fields precede path validation",
      request: { action: "diagnostics", file: "relative.ts", principal: {} },
      message: "the request has an unknown field",
    },
    {
      name: "position validation precedes cursor validation",
      request: {
        action: "definition",
        file: FILE,
        position: { ...POSITION, offset: 0 },
        cursor: "bad",
      },
      message: "the position has an unknown field",
    },
    {
      name: "position field validation precedes its unknown-field check",
      request: {
        action: "definition",
        file: FILE,
        position: { line: 0, offset: 0 },
      },
      message: "the position is not a valid LSP position",
    },
    {
      name: "apply branches reject preview fields before token validation",
      request: { action: "format", apply: true, applyToken: "bad", file: FILE },
      message: "the request has an unknown field",
    },
    {
      name: "preview apply validation precedes path validation",
      request: {
        action: "format",
        apply: "false",
        file: "relative.ts",
        options: FORMAT_OPTIONS,
      },
      message: "format requires apply:false or apply:true",
    },
    {
      name: "an unknown code-action operation precedes field validation",
      request: { action: "code_actions", operation: "bogus", extra: true },
      message: "the code action operation is not supported",
    },
    {
      name: "recovery inspect exclusivity precedes identifier validation",
      request: {
        action: "recovery",
        decision: "inspect",
        transactionId: "bad",
        applyToken: "bad",
      },
      message: "recovery inspect requires exactly one of transactionId or applyToken",
    },
    {
      name: "rename_file rejects identical paths after path validation",
      request: { action: "rename_file", apply: false, source: FILE, destination: FILE },
      message: "source and destination must differ",
    },
  ]

  for (const entry of cases) {
    assert.deepEqual(
      validateLspRequest(entry.request),
      { code: "invalid_request", message: entry.message },
      `contract validator: ${entry.name}`
    )
    const result = await engine.execute(entry.request)
    assert.equal(result.ok, false, entry.name)
    assert.equal(result.error.code, "invalid_request", entry.name)
    assert.equal(result.error.message, entry.message, entry.name)
  }
})

test("the table-driven validator preserves documented runtime hardening", () => {
  const cases = [
    {
      name: "UTF-8 byte bound",
      request: {
        action: "rename",
        apply: false,
        file: FILE,
        position: POSITION,
        newName: "あ".repeat(86),
      },
    },
    {
      name: "unpaired surrogate",
      request: {
        action: "rename",
        apply: false,
        file: FILE,
        position: POSITION,
        newName: "a\ud800b",
      },
    },
    {
      name: "NUL in a path",
      request: { action: "diagnostics", file: "/work/project/a\u0000.ts" },
    },
  ]

  for (const entry of cases) {
    assert.equal(validateLspRequest(entry.request)?.code, "invalid_request", entry.name)
  }
})
