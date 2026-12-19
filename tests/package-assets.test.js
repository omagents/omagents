import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { getCorePaths } from "../packages/core/src/paths.js"
import { getVenvPython } from "../packages/core/hooks/python-env.js"
import { withCorePackLock } from "./core-pack-lock.js"
import { runNpm } from "./npm-launcher.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const CORE_PATHS = getCorePaths()
const SEARCH_PROXY_MODULES = [
  "backends.mjs",
  "errors.mjs",
  "index.mjs",
  "remote-client.mjs",
  "router.mjs",
  "stdio-server.mjs",
]
const LSP_RUNTIME_MODULES = [
  "mcp-servers/lsp/index.mjs",
  "schemas/lsp-config-v1.json",
  "schemas/lsp-request-v1.json",
  "schemas/lsp-result-v1.json",
  "schemas/lsp-transaction-v1.json",
  "src/authorization.js",
  "src/env.js",
  "src/lsp/config.js",
  "src/lsp/documents.js",
  "src/lsp/edits.js",
  "src/lsp/engine.js",
  "src/lsp/mutation-adapter.js",
  "src/lsp/paths.js",
  "src/lsp/protocol.js",
  "src/lsp/results.js",
  "src/lsp/transactions.js",
]
const PUBLIC_JOB_BOARD_MODULES = [
  "src/index.js",
  "src/job-board/job-board.js",
  "src/job-board/presenters.js",
  "src/job-board/event-payload.js",
  "src/job-board/checkpoint.js",
]
const CORE_DURABLE_MODULE_EXPORTS = {
  "src/job-board/event-payload.js": [
    "buildSemanticPayload",
    "canonicalJson",
    "normalizeEventError",
    "parseEventSegment",
    "renderEventSegment",
  ],
  "src/job-board/checkpoint.js": ["buildCheckpoint", "checkpointShardKey", "validateCheckpoint"],
}
const OPENCODE_DURABLE_MODULE_EXPORTS = {
  "src/durable-v2/checkpoint-adapter.js": ["createCheckpointAdapter"],
  "src/durable-v2/controller.js": ["createDurableV2Controller"],
  "src/durable-v2/host-port.js": ["assertCandidateHostPort"],
  "src/durable-v2/instructions.js": ["DURABLE_V2_SYSTEM_PROMPT"],
  "src/durable-v2/request-proof.js": [
    "classifyCandidateFailure",
    "hashRequestMessage",
    "readCandidateRequestMessage",
    "readSuccessfulPrimaryProof",
  ],
}
function assertOpenCodePackageRootSurface(
  openCode,
  durableModules,
  label = "OpenCode package root"
) {
  assert.deepEqual(
    Object.keys(openCode).sort(),
    ["OmagentsPlugin", "default"],
    `${label} must expose exactly default and OmagentsPlugin`
  )
  assert.deepEqual(
    Object.keys(openCode.default).sort(),
    ["id", "server", "setup"],
    `${label} descriptor must expose exactly id, server, and setup`
  )
  const candidateValues = new Set(durableModules.flatMap((imported) => Object.values(imported)))
  for (const [name, value] of [
    ...Object.entries(openCode),
    ...Object.entries(openCode.default).map(([name, value]) => [`default.${name}`, value]),
  ]) {
    assert.equal(
      candidateValues.has(value),
      false,
      `${label} must not expose candidate value ${name}`
    )
  }
  for (const imported of durableModules) {
    for (const name of Object.keys(imported)) {
      assert.equal(name in openCode, false, `${label} must not expose candidate ${name}`)
    }
  }
}

function assertOpenCodePackedPaths(packedPaths) {
  for (const relativePath of packedPaths) {
    assert.doesNotMatch(
      relativePath,
      /(?:^|\/)(?:__mocks__|__tests__|fixtures?|tests?)(?:\/|$)|(?:^|\/)fake[-_]?host(?:[._-]|\/|$)/i,
      `OpenCode tarball must not publish test or fake-host fixture ${relativePath}`
    )
  }
}

// This is a deliberately small static boundary, not a JavaScript evaluator. It
// skips comments, quoted/raw template text, and regex literals, while scanning
// template expressions. Only literal import/export...from, import("..."), and
// require("...") specifiers are accepted. Executable process/require aliases,
// createRequire, nonliteral calls, and escaped specifiers are rejected rather
// than interpreted. Reflective or otherwise obfuscated module access is outside
// this guard; production modules still receive the repository syntax checks.
function lexDurableRuntimeSource(source) {
  const tokens = []
  const regexKeywords = new Set([
    "await",
    "case",
    "delete",
    "do",
    "else",
    "in",
    "instanceof",
    "new",
    "of",
    "return",
    "throw",
    "typeof",
    "void",
    "yield",
  ])

  function regexAllowed() {
    const previous = tokens.at(-1)
    if (!previous) return true
    if (previous.type === "identifier") return regexKeywords.has(previous.value)
    if (
      previous.type === "string" ||
      previous.type === "number" ||
      previous.type === "regex" ||
      previous.type === "template"
    ) {
      return false
    }
    return ![")", "]", "}", "++", "--"].includes(previous.value)
  }

  function readString(start) {
    const quote = source[start]
    let index = start + 1
    while (index < source.length) {
      if (source[index] === "\\") {
        index += 2
        continue
      }
      if (source[index] === quote) {
        tokens.push({ type: "string", value: source.slice(start + 1, index), quote })
        return index + 1
      }
      index += 1
    }
    throw new Error("unsupported unterminated string literal")
  }

  function readRegex(start) {
    let index = start + 1
    let characterClass = false
    while (index < source.length) {
      const character = source[index]
      if (character === "\\") {
        index += 2
        continue
      }
      if (character === "[") characterClass = true
      if (character === "]") characterClass = false
      if (character === "/" && !characterClass) {
        index += 1
        while (/[a-z]/i.test(source[index] ?? "")) index += 1
        tokens.push({ type: "regex", value: source.slice(start, index) })
        return index
      }
      if (character === "\n" || character === "\r") break
      index += 1
    }
    throw new Error("unsupported unterminated regex literal")
  }

  function readTemplate(start) {
    let index = start + 1
    while (index < source.length) {
      if (source[index] === "\\") {
        index += 2
        continue
      }
      if (source[index] === "`") {
        tokens.push({ type: "template" })
        return index + 1
      }
      if (source[index] === "$" && source[index + 1] === "{") {
        tokens.push({ type: "punctuator", value: "${" })
        index = readCode(index + 2, true)
        tokens.push({ type: "punctuator", value: "}" })
        continue
      }
      index += 1
    }
    throw new Error("unsupported unterminated template literal")
  }

  function readCode(start, templateExpression) {
    let index = start
    let braceDepth = 0
    while (index < source.length) {
      const character = source[index]
      if (templateExpression && character === "}" && braceDepth === 0) return index + 1
      if (/\s/.test(character)) {
        index += 1
        continue
      }
      if (character === "/" && source[index + 1] === "/") {
        const newline = source.slice(index + 2).search(/[\r\n]/)
        index = newline === -1 ? source.length : index + 2 + newline
        continue
      }
      if (character === "/" && source[index + 1] === "*") {
        const end = source.indexOf("*/", index + 2)
        if (end === -1) throw new Error("unsupported unterminated block comment")
        index = end + 2
        continue
      }
      if (character === '"' || character === "'") {
        index = readString(index)
        continue
      }
      if (character === "`") {
        index = readTemplate(index)
        continue
      }
      if (/[A-Za-z_$]/.test(character)) {
        let end = index + 1
        while (/[A-Za-z0-9_$]/.test(source[end] ?? "")) end += 1
        tokens.push({ type: "identifier", value: source.slice(index, end) })
        index = end
        continue
      }
      if (/[0-9]/.test(character)) {
        let end = index + 1
        while (/[A-Za-z0-9_.]/.test(source[end] ?? "")) end += 1
        tokens.push({ type: "number", value: source.slice(index, end) })
        index = end
        continue
      }
      if (character === "/" && regexAllowed()) {
        index = readRegex(index)
        continue
      }
      if (character === "{") braceDepth += 1
      if (character === "}" && braceDepth > 0) braceDepth -= 1
      const pair = source.slice(index, index + 2)
      const value = ["=>", "++", "--", "?.", "??", "==", "!=", "<=", ">="].includes(pair)
        ? pair
        : character
      tokens.push({ type: "punctuator", value })
      index += value.length
    }
    if (templateExpression) throw new Error("unsupported unterminated template expression")
    return index
  }

  readCode(0, false)
  return tokens
}

function literalCallSpecifier(tokens, openIndex) {
  if (tokens[openIndex + 1]?.type !== "string" || tokens[openIndex + 2]?.value !== ")") {
    return null
  }
  return tokens[openIndex + 1].value
}

function assertDurableRuntimeDependencies(relativePath, source, directory) {
  const tokens = lexDurableRuntimeSource(source)
  const specifiers = []
  function rejectUnchecked(construct) {
    assert.fail(
      `${relativePath} has unchecked ${construct}; only literal runtime specifiers are allowed`
    )
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.type === "string") {
      assert.doesNotMatch(
        token.value,
        /EXA_API_KEY|KEENABLE_API_KEY|YDC_API_KEY|GITHUB_TOKEN|CONTEXT7_API_KEY|DEEPSEEK_API_KEY/,
        `${relativePath} must not depend on tests, fake hosts, credentials, or provider configuration`
      )
      continue
    }
    if (token.type !== "identifier") continue
    if (token.value === "process") {
      assert.fail(
        `${relativePath} must not depend on process, credential, or provider configuration`
      )
    }
    if (token.value === "createRequire") rejectUnchecked("createRequire")
    if (token.value === "require") {
      if (tokens[index + 1]?.value !== "(") rejectUnchecked("require alias")
      const specifier = literalCallSpecifier(tokens, index + 1)
      if (specifier === null) rejectUnchecked("require(...)")
      specifiers.push(specifier)
    }
    if (token.value === "import" && tokens[index + 1]?.value === "(") {
      const specifier = literalCallSpecifier(tokens, index + 1)
      if (specifier === null) rejectUnchecked("import(...)")
      specifiers.push(specifier)
    }
    if (token.value === "import" && tokens[index + 1]?.type === "string") {
      specifiers.push(tokens[index + 1].value)
    }
    if (token.value === "from" && tokens[index + 1]?.type === "string") {
      specifiers.push(tokens[index + 1].value)
    }
  }

  for (const specifier of specifiers) {
    assert.ok(
      !specifier.includes("\\"),
      `${relativePath} has an unsupported escaped dependency specifier: ${specifier}`
    )
    assert.ok(
      specifier.startsWith(".") ||
        (specifier.startsWith("node:") && !/^node:test(?:\/|$)/.test(specifier)) ||
        (directory === "opencode" && specifier === "@omagents/core"),
      `${relativePath} has a non-runtime or provider dependency: ${specifier}`
    )
    assert.doesNotMatch(
      specifier,
      /(?:^|\/)(?:__mocks__|__tests__|fixtures?|tests?)(?:\/|\.|$)|fake[-_]?host|@opencode|@opencode-ai|cache-probe|EXA_API_KEY|KEENABLE_API_KEY|YDC_API_KEY|GITHUB_TOKEN|CONTEXT7_API_KEY|DEEPSEEK_API_KEY/i,
      `${relativePath} must not import a test fixture, fake host, host SDK, or credential: ${specifier}`
    )
  }
}

const SUPERPOWERS_SKILLS = [
  "brainstorming",
  "test-driven-development",
  "systematic-debugging",
  "writing-plans",
  "executing-plans",
  "requesting-code-review",
  "receiving-code-review",
  "using-git-worktrees",
  "verification-before-completion",
  "writing-skills",
  "subagent-driven-development",
  "dispatching-parallel-agents",
  "finishing-a-development-branch",
  "using-superpowers",
  "diagnosing-superpowers",
]

test("workspace-packed Core bundles the pinned Superpowers plugin and all 15 skills", () => {
  const superpowersPackage = JSON.parse(
    fs.readFileSync(path.join(CORE_PATHS.superpowersDir, "package.json"), "utf8")
  )
  const result = withCorePackLock(() =>
    runNpm(["pack", "--workspace", "@omagents/core", "--dry-run", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  )

  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message)
  const [artifact] = JSON.parse(result.stdout)
  const packedPaths = new Set([...artifact.files.map((file) => file.path), ...artifact.bundled])
  const expected = [
    superpowersPackage.main,
    ...SUPERPOWERS_SKILLS.map((skill) => `skills/${skill}/SKILL.md`),
  ]

  for (const relativePath of expected) {
    const bundledPath = `node_modules/superpowers/${relativePath}`
    assert.ok(packedPaths.has(bundledPath), `Core tarball must contain ${bundledPath}`)
  }
  assert.ok(artifact.bundled.includes("superpowers"), "npm must bundle Superpowers itself")
})

test("Core npm pack includes search proxy, the LSP entry, and public durable Board modules", () => {
  const result = withCorePackLock(() =>
    runNpm(["pack", "--workspace", "@omagents/core", "--dry-run", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  )

  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message)
  const [artifact] = JSON.parse(result.stdout)
  const packedPaths = new Set(artifact.files.map((file) => file.path))
  for (const name of SEARCH_PROXY_MODULES) {
    const relativePath = `mcp-servers/search-proxy/${name}`
    assert.ok(packedPaths.has(relativePath), `Core tarball must contain ${relativePath}`)
  }
  for (const relativePath of PUBLIC_JOB_BOARD_MODULES) {
    assert.ok(packedPaths.has(relativePath), `Core tarball must contain ${relativePath}`)
  }
  for (const relativePath of LSP_RUNTIME_MODULES) {
    assert.ok(packedPaths.has(relativePath), `Core tarball must contain ${relativePath}`)
  }
})

test("OpenCode npm pack includes every internal durable V2 module and no test fixtures", () => {
  const result = runNpm(["pack", "--workspace", "@omagents/omagents", "--dry-run", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })

  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message)
  const [artifact] = JSON.parse(result.stdout)
  const packedPaths = new Set(artifact.files.map((file) => file.path))
  for (const relativePath of Object.keys(OPENCODE_DURABLE_MODULE_EXPORTS)) {
    assert.ok(packedPaths.has(relativePath), `OpenCode tarball must contain ${relativePath}`)
  }
  assertOpenCodePackedPaths(packedPaths)
})

test("OpenCode packed-path validation rejects fake-host filenames without blocking runtime modules", () => {
  for (const relativePath of [
    "src/durable-v2/fake-host.js",
    "src/durable-v2/fake_host.cjs",
    "src/durable-v2/fakehost.mjs",
  ]) {
    assert.throws(
      () => assertOpenCodePackedPaths([relativePath]),
      /must not publish test or fake-host fixture/,
      `packed-path guard accepted ${relativePath}`
    )
  }
  assert.doesNotThrow(() => assertOpenCodePackedPaths(Object.keys(OPENCODE_DURABLE_MODULE_EXPORTS)))
})

test("new durable runtime modules have no test, host, credential, or provider dependency", async () => {
  const openCodeDurableImports = []
  for (const [directory, modules] of [
    ["core", CORE_DURABLE_MODULE_EXPORTS],
    ["opencode", OPENCODE_DURABLE_MODULE_EXPORTS],
  ]) {
    for (const [relativePath, exports] of Object.entries(modules)) {
      const modulePath = path.join(ROOT, "packages", directory, relativePath)
      const source = fs.readFileSync(modulePath, "utf8")
      assertDurableRuntimeDependencies(relativePath, source, directory)

      const imported = await import(pathToFileURL(modulePath).href)
      if (directory === "opencode") openCodeDurableImports.push(imported)
      for (const name of exports) {
        assert.ok(name in imported, `${relativePath} must export ${name} for internal consumers`)
      }
    }
  }

  const corePackage = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages", "core", "package.json"), "utf8")
  )
  const openCodePackage = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages", "opencode", "package.json"), "utf8")
  )
  assert.deepEqual(Object.keys(corePackage.dependencies), [
    "superpowers",
    "vscode-jsonrpc",
    "vscode-languageserver-protocol",
  ])
  assert.deepEqual(openCodePackage.dependencies, { "@omagents/core": corePackage.version })
  for (const pkg of [corePackage, openCodePackage]) {
    assert.equal(pkg.devDependencies, undefined, `${pkg.name} must not publish test tooling`)
    assert.equal(pkg.peerDependencies, undefined, `${pkg.name} must not require a host SDK`)
    assert.equal(pkg.optionalDependencies, undefined, `${pkg.name} must not add provider tooling`)
  }
  assert.equal(openCodePackage.bundledDependencies, undefined)

  const openCode = await import("../packages/opencode/src/index.js")
  assertOpenCodePackageRootSurface(openCode, openCodeDurableImports)
})

test("OpenCode package-root guard rejects aliases and descriptor exposure", async (t) => {
  const server = async () => {}
  const setup = async () => {}
  const candidate = () => {}
  const valid = { default: { id: "omagents", server, setup }, OmagentsPlugin: server }
  const durableModules = [{ createDurableV2Controller: candidate }]

  await t.test("legitimate root surface", () => {
    assert.doesNotThrow(() => assertOpenCodePackageRootSurface(valid, durableModules))
  })
  const fixtures = [
    ["original candidate name", { ...valid, createDurableV2Controller: candidate }],
    ["root alias", { ...valid, activate: candidate }],
    [
      "descriptor candidate property",
      { default: { ...valid.default, activate: candidate }, OmagentsPlugin: server },
    ],
    [
      "descriptor setup replacement",
      { default: { ...valid.default, setup: candidate }, OmagentsPlugin: server },
    ],
  ]
  for (const [name, root] of fixtures) {
    await t.test(name, () => {
      assert.throws(
        () => assertOpenCodePackageRootSurface(root, durableModules),
        /package root|candidate|descriptor/,
        `package-root guard accepted ${name}`
      )
    })
  }
})

test("durable runtime dependency guard rejects nonliteral and unchecked loading", async (t) => {
  const fixtures = [
    ["dynamic provider import", 'const provider = "exa-mcp-server"; await import(provider)'],
    [
      "dynamic credential loading",
      'const environment = process["env"]; const credential = ["EXA", "API", "KEY"].join("_"); await import(environment[credential])',
    ],
    [
      "ordinary nonliteral dynamic import",
      'const modulePath = "./instructions.js"; await import(modulePath)',
    ],
    [
      "nonliteral test-tool import without a denylisted literal",
      'const testTool = "node:" + "test"; await import(testTool)',
    ],
    [
      "nonliteral require without a denylisted literal",
      'const testTool = "node:" + "test"; require(testTool)',
    ],
    ["literal provider require", 'require("exa-mcp-server")'],
    ["static test-tool subpath import", 'import "node:test/reporters"'],
    [
      "createRequire loading",
      'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); require("./fake-host.js")',
    ],
    [
      "substitution-free template division does not swallow dynamic import before a comment",
      "const value = `` / 2; await import(provider); //",
    ],
    [
      "substitution-free template division does not swallow dynamic import before a regex",
      "const value = `` / 2; await import(provider); const pattern = /x/;",
    ],
    [
      "substitution-free template division does not swallow require",
      "const value = `` / 2; require(provider); //",
    ],
    [
      "substitution-free template division does not swallow createRequire",
      "const value = `` / 2; createRequire(import.meta.url); //",
    ],
  ]
  for (const [name, source] of fixtures) {
    await t.test(name, () => {
      assert.throws(
        () => assertDurableRuntimeDependencies("src/durable-v2/fixture.js", source, "opencode"),
        /unchecked|non-runtime|must not depend/,
        `dependency guard accepted: ${source}`
      )
    })
  }
})

test("durable runtime dependency guard ignores inert text and allows static runtime imports", () => {
  const source =
    String.raw`
import fs from "node:fs"
import { canonicalJson } from "./event-payload.js"
import { JobBoard } from "@omagents/core"
// import "exa-mcp-server"; process.env; node:test
/* require(provider); createRequire(import.meta.url) */
const documentation = 'await import(provider); require(provider); createRequire; process.env; node:test'
const template = ` +
    "`documentation: ${documentation}`" +
    String.raw`
const instructions = await import("./instructions.js")
const builtin = require("node:fs")
void [fs, canonicalJson, JobBoard, documentation, template, instructions, builtin]
`
  assert.doesNotThrow(() =>
    assertDurableRuntimeDependencies("src/durable-v2/fixture.js", source, "opencode")
  )
})

test("durable runtime dependency guard accepts template division and regex literals", () => {
  const source =
    'const documentation = "docs"; const empty = ``; const template = `documentation: ${documentation}`; ' +
    "const quotient = empty / 2; const substitutedQuotient = template / 2; const pattern = /x/; " +
    'const instructions = await import("./instructions.js"); const builtin = require("node:fs"); ' +
    "void [quotient, substitutedQuotient, pattern, instructions, builtin]"
  assert.doesNotThrow(() =>
    assertDurableRuntimeDependencies("src/durable-v2/fixture.js", source, "opencode")
  )
})

test("packed verification imports every new internal module without candidate activation", () => {
  const probe = fs.readFileSync(path.join(ROOT, "scripts", "test-packed-installs.js"), "utf8")
  for (const relativePath of [
    ...Object.keys(CORE_DURABLE_MODULE_EXPORTS),
    ...Object.keys(OPENCODE_DURABLE_MODULE_EXPORTS),
  ]) {
    assert.ok(probe.includes(`"${relativePath}"`), `packed probe must import ${relativePath}`)
  }
  for (const summary of [
    "coreDurableModules: 2",
    "openCodeDurableModules: 5",
    "openCodeCandidateRootExports: 0",
  ]) {
    assert.ok(probe.includes(summary), `packed probe must report ${summary}`)
  }
})

test("clean-room environments scrub all search credentials and live smoke covers fallback", () => {
  const packed = fs.readFileSync(path.join(ROOT, "scripts", "test-packed-installs.js"), "utf8")
  const harness = fs.readFileSync(path.join(ROOT, "scripts", "packed-harness.js"), "utf8")
  const browser = fs.readFileSync(
    path.join(ROOT, "packages", "dsh", "test", "browser-job-board.spec.ts"),
    "utf8"
  )
  const live = fs.readFileSync(
    path.join(ROOT, "packages", "core", "test", "search-proxy-live.test.js"),
    "utf8"
  )

  function objectAfter(source, marker, fromIndex = 0) {
    const markerIndex = source.indexOf(marker, fromIndex)
    assert.notEqual(markerIndex, -1, `missing source marker: ${marker}`)
    const open = source.indexOf("{", markerIndex + marker.length)
    assert.notEqual(open, -1, `missing object after source marker: ${marker}`)
    let depth = 0
    for (let index = open; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1
      if (source[index] === "}") {
        depth -= 1
        if (depth === 0) return source.slice(open, index + 1)
      }
    }
    assert.fail(`unclosed object after source marker: ${marker}`)
  }

  const missingCredentials = []
  function assertEnvironment(block, label) {
    for (const key of ["EXA_API_KEY", "KEENABLE_API_KEY", "YDC_API_KEY"]) {
      if (!new RegExp(`\\b${key}:\\s*""`).test(block)) {
        missingCredentials.push(`${label}: ${key}`)
      }
    }
  }

  const handshake = objectAfter(packed, "function assertSearchProxyHandshake(entry)")
  assertEnvironment(objectAfter(handshake, "env:"), "packed Proxy handshake")
  const cli = objectAfter(packed, "function runCli(packageName, relativeCli, cwd)")
  assertEnvironment(objectAfter(cli, "env:"), "packed CLI")
  const probe = objectAfter(packed, "async function runProbe(name, source, cwd)")
  assertEnvironment(objectAfter(probe, "env:"), "outer packed probe")
  const offline = objectAfter(harness, "function offlineEnvironment(home)")
  assertEnvironment(objectAfter(offline, "return"), "offlineEnvironment()")
  const host = objectAfter(browser, "async function startHost(summary, port)")
  assertEnvironment(objectAfter(host, "values:"), "browser Host launch")
  const outerBrowserStart = browser.indexOf("const previousEnv = new Map()")
  assert.notEqual(outerBrowserStart, -1, "missing outer browser environment scope")
  assertEnvironment(
    objectAfter(browser, "const env =", outerBrowserStart),
    "outer browser environment"
  )
  const anonymous = objectAfter(live, "function anonymousEnvironment()")
  assertEnvironment(objectAfter(anonymous, "return"), "anonymous live environment")
  assert.deepEqual(
    missingCredentials,
    [],
    "every applicable environment block must explicitly clear all three search credentials"
  )

  assert.match(live, /forced Exa and Keenable transport failures reach anonymous live You\.com/)
  assert.match(live, /config\.provider === "exa" \|\| config\.provider === "keenable"/)
  assert.match(
    live,
    /assert\.deepEqual\(\s*metadata\.fallbacks,\s*\[\s*\{ from: "exa", code: "transport" \},\s*\{ from: "keenable", code: "transport" \},?\s*\],?\s*\)/
  )
})

test("release verification exposes aligned pack, clean-room, and browser automation", () => {
  const rootPackage = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
  assert.equal(rootPackage.scripts["pack:all"], "node scripts/pack-all.js")
  assert.equal(rootPackage.scripts["test:packed"], "node --test scripts/test-packed-installs.js")
  assert.equal(rootPackage.scripts["test:browser"], "node scripts/test-browser.js")

  const packages = ["core", "opencode", "codex", "dsh"].map((directory) =>
    JSON.parse(fs.readFileSync(path.join(ROOT, "packages", directory, "package.json"), "utf8"))
  )
  assert.deepEqual([...new Set(packages.map((pkg) => pkg.version))], [rootPackage.version])
  for (const pkg of packages) {
    assert.equal(pkg.scripts?.prepare, undefined, `${pkg.name} must not require user-side prepare`)
    assert.equal(pkg.scripts?.postinstall, undefined, `${pkg.name} must not require postinstall`)
  }
})

test("standalone browser preparation is bounded separately and precedes the browser watchdog", () => {
  const launcher = fs.readFileSync(path.join(ROOT, "scripts", "test-browser.js"), "utf8")
  const preparation = fs.readFileSync(
    path.join(ROOT, "scripts", "prepare-browser-clean-room.js"),
    "utf8"
  )
  const prepareIndex = launcher.indexOf(
    'path.join(ROOT, "scripts", "prepare-browser-clean-room.js")'
  )
  const browserIndex = launcher.indexOf(
    'path.join(ROOT, "packages", "dsh", "test", "browser-job-board.spec.ts")'
  )
  assert.ok(prepareIndex > 0, "the bounded preparation child must exist")
  assert.ok(browserIndex > prepareIndex, "package preparation must precede the browser test")
  assert.match(launcher, /OMAGENTS_BROWSER_PREPARE_TIMEOUT_MS \?\? 900_000/)
  assert.match(launcher, /timeoutMs: preparationTimeoutMs/)
  assert.match(launcher, /OMAGENTS_BROWSER_TEST_TIMEOUT_MS \?\? 120_000/)
  assert.match(launcher, /timeoutMs: browserTimeoutMs/)
  assert.match(preparation, /ensureCleanRoom\(\)/, "valid packed-first installs must be reused")
  assert.match(preparation, /reused: summary\.reused === true/)
})

test("browser installation and packed probes have bounded process lifecycles", () => {
  const browser = fs.readFileSync(path.join(ROOT, "scripts", "test-browser.js"), "utf8")
  assert.match(browser, /OMAGENTS_BROWSER_INSTALL_TIMEOUT_MS/)
  assert.match(browser, /timeoutMs: installTimeoutMs/)

  const packed = fs.readFileSync(path.join(ROOT, "scripts", "test-packed-installs.js"), "utf8")
  assert.match(packed, /OMAGENTS_PACKED_TEST_TIMEOUT_MS \?\? 1_800_000/)
  assert.match(packed, /OMAGENTS_PACKED_PROBE_TIMEOUT_MS \?\? 120_000/)
  assert.match(packed, /timeout: 30_000/)
  assert.match(packed, /finally \{/)
  assert.match(packed, /server\?\.listening/)
  assert.match(packed, /Promise\.resolve\(entry\.fiber\.dispose\(\)\)/)
})

test("CI compiles Python directories without shell-specific wildcard expansion", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  assert.match(workflow, /python -m compileall -q packages\/core\/skills\/deep-research\/scripts/)
  assert.match(workflow, /python -m compileall -q packages\/core\/skills\/_shared\/scripts/)
  assert.doesNotMatch(workflow, /python -m py_compile[^\n]*\*\.py/)
})

test("browser CI provisions and passes an isolated interpreter on every OS", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  const browserJob = workflow.split("  browser:")[1]
  assert.ok(browserJob, "the browser job must exist")
  assert.match(
    browserJob,
    /actions\/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7\.1\.0/
  )
  assert.match(browserJob, /python -m venv \.omagents\/ci-venv/)
  assert.match(browserJob, /python_bin: \.omagents\/ci-venv\/bin\/python/)
  assert.match(browserJob, /python_bin: \.omagents\/ci-venv\/Scripts\/python\.exe/)
  assert.match(
    browserJob,
    /OMAGENTS_TEST_PYTHON: \$\{\{ github\.workspace \}\}\/\$\{\{ matrix\.python_bin \}\}/
  )
  const browserSpec = fs.readFileSync(
    path.join(ROOT, "packages", "dsh", "test", "browser-job-board.spec.ts"),
    "utf8"
  )
  assert.doesNotMatch(browserSpec, /process\.env\.OMAGENTS_TEST_PYTHON \|\| "python3"/)
})

test("CI matrix Python key uses expression-safe underscore naming", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  assert.doesNotMatch(workflow, /python-bin:/)
  assert.doesNotMatch(workflow, /matrix\.python-bin/)
  assert.match(workflow, /python_bin:/)
  assert.match(workflow, /matrix\.python_bin/)
})

test("CI matrix Python paths stay relative while test interpreters are absolute", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  assert.doesNotMatch(workflow, /python_bin:\s*\$\{\{/)
  assert.match(workflow, /python_bin: \.omagents\/ci-venv\/bin\/python/)
  assert.match(workflow, /python_bin: \.omagents\/ci-venv\/Scripts\/python\.exe/)
  assert.match(workflow, /OMAGENTS_TEST_PYTHON: \$\{\{ github\.workspace \}\}/)
})

test("packed Python and CLI path rules remain Windows-safe", () => {
  const windowsVenv = "C:\\Users\\release\\.venvs\\omagents"
  assert.equal(
    getVenvPython(windowsVenv, "win32"),
    "C:\\Users\\release\\.venvs\\omagents\\Scripts\\python.exe"
  )
  assert.equal(getVenvPython("/opt/omagents", "linux"), path.join("/opt/omagents", "bin", "python"))
  for (const directory of ["opencode", "codex"]) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT, "packages", directory, "package.json"), "utf8")
    )
    for (const cli of Object.values(pkg.bin ?? {})) {
      const source = fs.readFileSync(path.join(ROOT, "packages", directory, cli), "utf8")
      assert.ok(source.startsWith("#!/usr/bin/env node\n"), `${cli} needs a portable Node launcher`)
      assert.doesNotMatch(
        source,
        /(?:^|[^\w])(?:bash|sh)\s+-c/,
        `${cli} must not require a Unix shell`
      )
    }
  }
})

test("Windows checkouts preserve LF and platform-correct Unix Python expectations", () => {
  const attributesPath = path.join(ROOT, ".gitattributes")
  assert.equal(
    fs.existsSync(attributesPath),
    true,
    ".gitattributes must normalize checkout line endings"
  )
  const attributes = fs.readFileSync(attributesPath, "utf8")
  assert.match(attributes, /^\* text=auto eol=lf$/m)
  const probe = fs.readFileSync(path.join(ROOT, "scripts", "test-packed-installs.js"), "utf8")
  assert.match(probe, /path\.join\("\/opt\/release", "bin", "python"\)/)
})

test("DSH skill overrides never add an OpenCode background launch argument", () => {
  const overrideRoot = path.join(CORE_PATHS.skillsDir)
  const stack = [overrideRoot]
  const overrides = []
  while (stack.length > 0) {
    const directory = stack.pop()
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) stack.push(entryPath)
      else if (entry.name.endsWith(".dsh.md")) overrides.push(entryPath)
    }
  }
  assert.equal(overrides.length, 2)
  for (const override of overrides) {
    const source = fs.readFileSync(override, "utf8")
    assert.doesNotMatch(source, /subagent\([^\n)]*\bbackground\s*:/i, override)
    assert.doesNotMatch(source, /OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS/, override)
  }
})
