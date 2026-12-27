import { test } from "node:test"
import assert from "node:assert"
import { runNpm } from "./npm-launcher.js"
import fs from "node:fs"
import path from "node:path"
import * as core from "../packages/core/src/index.js"

const ROOT = path.resolve(import.meta.dirname, "..")

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), "utf8"))
}

test("root is private and exposes the OpenCode workspace package", () => {
  const root = readJson("package.json")
  const opencode = readJson("packages/opencode/package.json")

  assert.equal(root.private, true)
  assert.deepEqual(root.workspaces, ["packages/*"])
  assert.equal(root.name, "@omagents/omagents")
  assert.equal(opencode.name, "@omagents/omagents")
  assert.equal(opencode.version, root.version)
})

test("OpenCode depends on Core and Core bundles pinned Superpowers assets", () => {
  const pkg = readJson("packages/opencode/package.json")
  const corePackage = readJson("packages/core/package.json")

  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "src/index.js")
  assert.deepEqual(pkg.bin, {
    omagents: "bin/install.js",
    "omagents-doctor": "bin/doctor.js",
  })
  assert.equal(pkg.dependencies["@omagents/core"], corePackage.version)
  assert.equal(pkg.dependencies.superpowers, undefined)
  assert.ok(
    corePackage.dependencies.superpowers.includes("#22f0b463e7a5e579904dd6211a520321035526f7")
  )
  assert.ok(corePackage.bundledDependencies.includes("superpowers"))
})

test("Core exposes Board and event primitives without storage internals", () => {
  const functions = [
    "JobBoard",
    "createArtifactStore",
    "artifactIdFor",
    "canonicalJson",
    "normalizeEventError",
    "buildSemanticPayload",
    "renderEventSegment",
    "parseEventSegment",
    "checkpointShardKey",
    "buildCheckpoint",
    "validateCheckpoint",
  ]
  for (const name of functions) assert.equal(typeof core[name], "function", name)

  assert.equal(core.EVENT_PAYLOAD_SCHEMA_VERSION, 1)
  assert.equal(core.EVENT_SENTINEL, "OMAGENTS_DURABLE_EVENT_V1")
  assert.equal(core.EVENT_SEGMENT_LIMIT_BYTES, 32 * 1024)
  assert.equal(core.CHECKPOINT_MANIFEST_KEY, "omagents.job-board")
  assert.equal(core.CHECKPOINT_ENCODING, "omagents-checkpoint-utf8-json-v1")
  assert.equal(core.CHECKPOINT_VALUE_BUDGET_BYTES, 240 * 1024)

  for (const name of [
    "emptyJobSnapshot",
    "upgradeJobSnapshot",
    "validateJobSnapshot",
    "createJobRecord",
    "createParentProtocolRecord",
    "JsonJobStore",
    "createBoardServiceClient",
    "acquireProfileOwnership",
  ]) {
    assert.equal(name in core, false, `${name} must remain internal or removed`)
  }
})

function assertInactiveProductionEntry(source) {
  const setupStart = source.indexOf("async function setupV2(ctx)")
  const setupEnd = source.indexOf("export default", setupStart)
  assert.ok(setupStart >= 0 && setupEnd > setupStart, "setupV2() must remain inspectable")
  const setup = source.slice(setupStart, setupEnd)

  assert.match(setup, /cleanupParallel = await setupParallelV2\(ctx\)/)
  assert.doesNotMatch(setup, /setupParallelV2\(ctx\s*,/)
  assert.doesNotMatch(setup, /candidateHost|onCandidateController|durable-v2/)
  assert.doesNotMatch(
    source,
    /candidate|durable[-_ ]?v2/i,
    "the complete production entry must not import or wire a durable candidate"
  )
  assert.match(
    source.slice(setupEnd),
    /^export default\s*\{\s*id:\s*"omagents",\s*server:\s*OmagentsPlugin,\s*setup:\s*setupV2,?\s*\};?\s*$/,
    "the exported descriptor must end the entry with exactly setup: setupV2"
  )
}

test("production setupV2 keeps the legacy parallel port without candidate activation", () => {
  const source = fs.readFileSync(path.join(ROOT, "packages", "opencode", "src", "index.js"), "utf8")
  assertInactiveProductionEntry(source)
})

test("production-inactivity guard rejects alternate setup wiring and entry imports", async (t) => {
  const source = fs.readFileSync(path.join(ROOT, "packages", "opencode", "src", "index.js"), "utf8")
  const fixtures = [
    [
      "candidate-injecting setup wrapper",
      source.replace("setup: setupV2,", "setup: async (ctx) => setupV2(ctx, { candidateHost }),"),
    ],
    [
      "top-level candidate import",
      `import { createDurableV2Controller } from "./durable-v2/controller.js"\n${source}`,
    ],
    [
      "candidate port argument control",
      source.replace("setupParallelV2(ctx)", "setupParallelV2(ctx, { candidateHost })"),
    ],
  ]
  for (const [name, fixture] of fixtures) {
    await t.test(name, () => {
      assert.throws(
        () => assertInactiveProductionEntry(fixture),
        /candidate|durable|setup: setupV2/i,
        `production-inactivity guard accepted ${name}`
      )
    })
  }
})

test("formatting checks stay wired into CI and the release gate from one source", () => {
  const root = readJson("package.json")
  const gate = fs.readFileSync(path.join(ROOT, "scripts", "check-release.js"), "utf8")
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")

  assert.ok(
    root.scripts["format:check"].includes(".opencode/plugins/*.js"),
    "format:check must cover .opencode/plugins like CI"
  )
  assert.ok(gate.includes('"format:check"'), "release gate must run the format check")
  assert.ok(
    ci.includes("npm run format:check"),
    "CI must use the shared format:check script instead of a duplicated glob list"
  )
})

test("every workspace with tests is discovered exactly once, including Codex", () => {
  const root = readJson("package.json")
  assert.doesNotMatch(root.scripts.test, /packages\/codex\/test/)
  assert.doesNotMatch(root.scripts.test, /packages\/core\/test/)

  const workspaceDirectories = fs
    .readdirSync(path.join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  for (const directory of workspaceDirectories) {
    const testDirectory = path.join(ROOT, "packages", directory, "test")
    if (!fs.existsSync(testDirectory)) continue
    const pkg = readJson(`packages/${directory}/package.json`)
    assert.ok(
      pkg.scripts?.test,
      `${pkg.name} has test files but npm test --workspaces would skip them`
    )
  }

  const result = runNpm(["test", "--workspaces", "--if-present", "--dry-run"], {
    cwd: ROOT,
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const output = `${result.stdout}\n${result.stderr}`
  assert.equal(output.match(/@omagents\/omagents-codex/g)?.length, 1, output)
  assert.equal(output.match(/@omagents\/omagents-dsh/g)?.length, 1, output)
  assert.equal(output.match(/@omagents\/omagents-pi/g)?.length, 1, output)
})

test("development entry only re-exports the packaged OpenCode implementation", () => {
  const developmentEntry = path.join(ROOT, ".opencode", "plugins", "index.js")
  const packageSource = path.join(ROOT, "packages", "opencode", "src")

  assert.equal(
    fs.readFileSync(developmentEntry, "utf8"),
    'export { default, OmagentsPlugin } from "../../packages/opencode/src/index.js"\n'
  )
  assert.ok(fs.existsSync(path.join(packageSource, "index.js")))
  assert.ok(fs.existsSync(path.join(packageSource, "parallel.js")))
  assert.deepEqual(
    fs.readdirSync(path.dirname(developmentEntry)).filter((file) => file.endsWith(".js")),
    ["index.js"],
    "the parallel engine must not be auto-discovered from the repository root"
  )
})
