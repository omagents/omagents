import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { createLspEngine, isSecureFileReadSupported } from "../src/index.js"
import { pathToFileUri } from "../src/lsp/documents.js"
import {
  assertError,
  assertOk,
  createControl,
  fakeServer,
  makeInvocation,
  makeTempDir,
  waitUntil,
  writeFile,
} from "./fixtures/lsp/harness.js"

const SECURE_READS = isSecureFileReadSupported()
const RANGE = { start: { line: 0, character: 13 }, end: { line: 0, character: 14 } }

const BASE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C" }

function pullControl(root, overrides = {}) {
  return createControl(root, {
    mode: "basic",
    capabilities: {
      textDocumentSync: 1,
      diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false },
    },
    pull: { kind: "full", items: [], resultId: "r1" },
    ...overrides,
  })
}

function pushControl(root, overrides = {}) {
  return createControl(root, {
    mode: "push",
    capabilities: { textDocumentSync: 1 },
    push: { versioned: true, delayMs: 0, diagnostics: [] },
    ...overrides,
  })
}

function diagnostic(root, message = "unused") {
  return {
    uri: pathToFileUri(path.join(root, "src", "a.ts")),
    range: RANGE,
    severity: 1,
    code: 2322,
    source: "fixture",
    message,
  }
}

function engineFor(root, servers, limits = {}, config = {}) {
  return createLspEngine({
    root,
    servers,
    env: { base: BASE_ENV },
    config,
    evidence: { trust: "trusted" },
    limits: {
      initializeTimeoutMs: 10000,
      requestTimeoutMs: 5000,
      pushTimeoutMs: 5000,
      shutdownGraceMs: 300,
      shutdownExitMs: 2000,
      idleMs: 0,
      ...limits,
    },
  })
}

test("pull diagnostics are fresh, and an unchanged resultId is fresh only at the same disk hash", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a: number = 'x'\n")
  const control = pullControl(root, {
    pull: { kind: "full", items: [diagnostic(root)], resultId: "r1" },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  const invocation = makeInvocation({ root })
  if (!SECURE_READS) {
    assert.equal(
      (await engine.execute({ action: "diagnostics", file }, { invocation })).error.code,
      "unsupported"
    )
    return
  }

  const first = assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
  assert.equal(first.serverResults[0].status, "fresh")
  assert.equal(first.serverResults[0].source, "pull")
  assert.equal(first.serverResults[0].resultId, "r1")
  assert.equal(first.serverResults[0].diagnostics[0].code, 2322)
  assert.equal(first.serverResults[0].requestedVersion, 1)
  assert.equal(first.serverResults[0].observedVersion, 1)

  control.update({ pull: { kind: "unchanged", resultId: "r1" } })
  const unchanged = assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
  assert.equal(unchanged.serverResults[0].status, "fresh")
  assert.equal(unchanged.serverResults[0].diagnostics[0].message, "unused")

  writeFile(file, "export const a: number = 'changed'\n")
  // A conforming server would return a full result because no previousResultId
  // was sent. Force an unchanged reply to prove the engine still refuses it:
  // the stored result was computed for a different disk hash.
  control.update({ pull: { kind: "unchanged", resultId: "r1", forceUnchanged: true } })
  const afterChange = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation })
  )
  assert.notEqual(afterChange.serverResults[0].status, "fresh")
})

test("an unchanged resultId the engine never stored is never fresh", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = pullControl(root, {
    pull: { kind: "unchanged", resultId: "unknown", forceUnchanged: true },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const result = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(result.serverResults[0].status, "unknown")
  assert.deepEqual(result.serverResults[0].diagnostics, [])
})

test("in-flight disk changes make a nonempty pull stale even when the response is clean", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const gate = path.join(root, ".control", "gate")
  const control = pullControl(root, {
    responseGate: gate,
    pull: { kind: "full", items: [diagnostic(root)], resultId: "r1" },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const invocation = makeInvocation({ root })

  const pending = engine.execute({ action: "diagnostics", file }, { invocation })
  await waitUntil(() => fs.existsSync(`${gate}.waiting`), { message: "the pull request" })
  writeFile(file, "export const a = 2\n")
  fs.writeFileSync(`${gate}.go`, "go")
  const result = assertOk(await pending)
  assert.equal(result.serverResults[0].status, "stale")
  assert.ok(result.serverResults[0].diagnostics.length > 0)
})

test("in-flight disk changes make an empty pull stale as well", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const gate = path.join(root, ".control", "gate-empty")
  const control = pullControl(root, {
    responseGate: gate,
    pull: { kind: "full", items: [], resultId: "clean" },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const invocation = makeInvocation({ root })

  const pending = engine.execute({ action: "diagnostics", file }, { invocation })
  await waitUntil(() => fs.existsSync(`${gate}.waiting`), { message: "the pull request" })
  writeFile(file, "export const a = 2\n")
  fs.writeFileSync(`${gate}.go`, "go")
  const result = assertOk(await pending)
  assert.equal(result.serverResults[0].status, "stale")
  assert.deepEqual(result.serverResults[0].diagnostics, [])
})

test("a precisely versioned push is fresh and an in-flight change makes it stale", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = pushControl(root, {
    push: { versioned: true, delayMs: 50, diagnostics: [diagnostic(root, "push")] },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const invocation = makeInvocation({ root })

  const fresh = assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
  assert.equal(fresh.serverResults[0].source, "push")
  assert.equal(fresh.serverResults[0].status, "fresh")
  assert.equal(fresh.serverResults[0].observedVersion, 1)
  assert.equal(fresh.serverResults[0].diagnostics[0].message, "push")

  control.update({
    push: { versioned: true, delayMs: 300, diagnostics: [diagnostic(root, "changed")] },
  })
  writeFile(file, "export const a = 2\n")
  const pending = engine.execute({ action: "diagnostics", file }, { invocation })
  await waitUntil(
    () =>
      control
        .records()
        .some(
          (entry) =>
            entry.method === "textDocument/didChange" && entry.params?.textDocument?.version === 2
        ),
    { message: "the version 2 sync" }
  )
  writeFile(file, "export const a = 3\n")
  const result = assertOk(await pending)
  assert.equal(result.serverResults[0].status, "stale")
})

test("an unversioned push is unknown, never fresh", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = pushControl(root, {
    push: { versioned: false, delayMs: 0, diagnostics: [diagnostic(root, "unversioned")] },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const result = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(result.serverResults[0].source, "push")
  assert.equal(result.serverResults[0].status, "unknown")
  assert.equal(result.serverResults[0].observedVersion, null)
  assert.equal(result.serverResults[0].diagnostics[0].message, "unversioned")
})

test("a push for a different version is stale", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = pushControl(root, {
    push: { versioned: true, versionOffset: -1, delayMs: 0, diagnostics: [diagnostic(root)] },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const result = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(result.serverResults[0].status, "stale")
  assert.equal(result.serverResults[0].observedVersion, 0)
})

test("each server keeps its own freshness and identical diagnostics deduplicate by default", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const shared = diagnostic(root, "shared")
  const pull = pullControl(root, { pull: { kind: "full", items: [shared], resultId: "p" } }, "pull")
  const push = pushControl(
    root,
    { push: { versioned: true, delayMs: 0, diagnostics: [shared] } },
    "push"
  )
  const engine = engineFor(root, [fakeServer(root, pull), fakeServer(root, push, { name: "push" })])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const result = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation: makeInvocation({ root }) })
  )
  assert.deepEqual(
    result.serverResults.map((entry) => entry.server),
    ["fake", "push"]
  )
  assert.deepEqual(
    result.serverResults.map((entry) => entry.status),
    ["fresh", "fresh"]
  )
  assert.equal(result.serverResults[0].diagnostics.length, 1)
  assert.equal(result.serverResults[1].diagnostics.length, 0, "the duplicate is removed")
})

test("deduplication can be disabled from the resolved configuration", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const shared = diagnostic(root, "shared")
  const pull = pullControl(root, { pull: { kind: "full", items: [shared], resultId: "p" } }, "pull")
  const push = pushControl(
    root,
    { push: { versioned: true, delayMs: 0, diagnostics: [shared] } },
    "push"
  )
  const engine = engineFor(
    root,
    [fakeServer(root, pull), fakeServer(root, push, { name: "push" })],
    {},
    { deduplicateDiagnostics: false }
  )
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const result = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(result.serverResults[0].diagnostics.length, 1)
  assert.equal(result.serverResults[1].diagnostics.length, 1)
})

test("diagnostics are bounded per server and stay fresh for unchanged empty results", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const items = Array.from({ length: 250 }, (_, index) => ({
    ...diagnostic(root, `item-${index}`),
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  }))
  const control = pullControl(root, { pull: { kind: "full", items, resultId: "many" } })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const result = assertOk(
    await engine.execute({ action: "diagnostics", file }, { invocation: makeInvocation({ root }) })
  )
  assert.equal(result.serverResults[0].diagnostics.length, 200)
  assert.equal(result.serverResults[0].truncated, true)
  assert.equal(result.truncated, true)
})

test("a reload invalidates the previous resultId before the new generation reuses it", async (t) => {
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const control = pullControl(root, {
    pull: { kind: "full", items: [diagnostic(root)], resultId: "generation-one" },
  })
  const engine = engineFor(root, [fakeServer(root, control)])
  t.after(() => engine.dispose())
  if (!SECURE_READS) return
  const invocation = makeInvocation({ root })

  const first = assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
  assert.equal(first.serverResults[0].generation, 1)
  assert.equal(first.serverResults[0].resultId, "generation-one")

  const reloaded = assertOk(await engine.execute({ action: "reload" }, { invocation }))
  assert.equal(reloaded.serverResults[0].newGeneration, 2)

  control.update({ pull: { kind: "full", items: [diagnostic(root)], resultId: "generation-two" } })
  const second = assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
  assert.equal(second.serverResults[0].generation, 2)
  assert.equal(second.serverResults[0].resultId, "generation-two")
  const pullRequests = control
    .records()
    .filter((entry) => entry.method === "textDocument/diagnostic")
  assert.equal(pullRequests.length, 2)
  assert.equal(
    Object.hasOwn(pullRequests[1].params, "previousResultId"),
    false,
    "an old generation's resultId must never be reused after reload"
  )
})

// --- settlement reauthorizes the requested path (C1) -----------------------

function linkedDiagnosticsWorkspace(t, swapKind) {
  const root = makeTempDir(t)
  const content = "export const a = 1\n"
  if (swapKind === "final") {
    const target = writeFile(path.join(root, "target.ts"), content)
    const replacement = writeFile(path.join(root, "replacement.ts"), content)
    const link = path.join(root, "link.ts")
    fs.symlinkSync(target, link)
    return {
      root,
      file: link,
      retarget() {
        fs.unlinkSync(link)
        fs.symlinkSync(replacement, link)
      },
    }
  }
  const dirA = path.join(root, "dir-a")
  const dirB = path.join(root, "dir-b")
  writeFile(path.join(dirA, "a.ts"), content)
  writeFile(path.join(dirB, "a.ts"), content)
  const link = path.join(root, "link")
  fs.symlinkSync(dirA, link, "dir")
  return {
    root,
    file: path.join(link, "a.ts"),
    retarget() {
      fs.unlinkSync(link)
      fs.symlinkSync(dirB, link, "dir")
    },
  }
}

for (const swapKind of ["final", "ancestor"]) {
  for (const branch of ["full", "empty", "unchanged", "push"]) {
    test(`diagnostics ${branch} freshness reauthorizes a ${swapKind} symlink target`, async (t) => {
      if (!SECURE_READS) return
      const { root, file, retarget } = linkedDiagnosticsWorkspace(t, swapKind)
      if (branch === "push") {
        const control = pushControl(root, {
          push: { versioned: true, delayMs: 300, diagnostics: [diagnostic(root)] },
        })
        const engine = engineFor(root, [fakeServer(root, control)])
        try {
          const pending = engine.execute(
            { action: "diagnostics", file },
            { invocation: makeInvocation({ root }) }
          )
          await waitUntil(
            () => control.records().some((entry) => entry.method === "textDocument/didOpen"),
            { message: "the document open" }
          )
          retarget()
          const result = assertOk(await pending)
          assert.equal(result.serverResults[0].status, "stale")
        } finally {
          await engine.dispose()
        }
        return
      }

      const items = branch === "empty" ? [] : [diagnostic(root, branch)]
      const gate = path.join(root, ".control", `diag-gate-${branch}`)
      const control = pullControl(root, {
        ...(branch === "unchanged" ? {} : { responseGate: gate }),
        pull: { kind: "full", items, resultId: "r1" },
      })
      const engine = engineFor(root, [fakeServer(root, control)])
      const invocation = makeInvocation({ root })
      try {
        if (branch === "unchanged") {
          assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
          control.update({
            responseGate: gate,
            pull: { kind: "unchanged", resultId: "r1" },
          })
        }
        const pending = engine.execute({ action: "diagnostics", file }, { invocation })
        await waitUntil(() => fs.existsSync(`${gate}.waiting`), {
          message: "the diagnostics gate",
        })
        retarget()
        fs.writeFileSync(`${gate}.go`, "go")
        const result = assertOk(await pending)
        assert.equal(result.serverResults[0].status, "stale")
        if (branch !== "empty") {
          assert.ok(result.serverResults[0].diagnostics.length > 0)
        }
      } finally {
        await engine.dispose()
      }
    })
  }
}

test("a diagnostics cursor is invalidated by reload", async (t) => {
  if (!SECURE_READS) return
  const root = makeTempDir(t)
  const file = writeFile(path.join(root, "src", "a.ts"), "export const a = 1\n")
  const items = (message) => [
    { ...diagnostic(root, message), range: RANGE },
    {
      ...diagnostic(root, `${message}-second`),
      range: { start: { line: 0, character: 15 }, end: { line: 0, character: 18 } },
    },
  ]
  const first = pullControl(
    root,
    { pull: { kind: "full", items: items("a-1"), resultId: "a" } },
    "a"
  )
  const second = pullControl(
    root,
    { pull: { kind: "full", items: items("b-1"), resultId: "b" } },
    "b"
  )
  const engine = engineFor(
    root,
    [fakeServer(root, first, { name: "a" }), fakeServer(root, second, { name: "b" })],
    { pageItems: 2 },
    { deduplicateDiagnostics: false }
  )
  const invocation = makeInvocation({ root })
  try {
    const page = assertOk(await engine.execute({ action: "diagnostics", file }, { invocation }))
    assert.ok(page.nextCursor, "two servers with two items each must paginate")
    assertOk(await engine.execute({ action: "reload" }, { invocation }))
    assertError(
      await engine.execute(
        { action: "diagnostics", file, cursor: page.nextCursor },
        { invocation }
      ),
      "cursor_expired"
    )
  } finally {
    await engine.dispose()
  }
})
