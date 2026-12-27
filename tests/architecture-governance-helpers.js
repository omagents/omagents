import Ajv2020 from "ajv/dist/2020.js"
import fs from "node:fs"
import path from "node:path"
import ts from "typescript-v6"

import { resolveMcpServers } from "../packages/core/src/mcp/resolve-servers.js"

export const ROOT = path.resolve(import.meta.dirname, "..")
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"])
const CONFIG_EXTENSIONS = new Set([".json", ".yml", ".yaml"])
const GLOBAL_SOURCE_ROOTS = ["tests", "scripts", "evals", ".opencode/plugins"]
const WORKSPACE_SOURCE_ROOTS = {
  core: ["src", "hooks", "scripts", "mcp-servers", "test"],
  opencode: ["src", "bin", "test"],
  codex: ["src", "bin", "test"],
  pi: ["src", "bin", "test"],
  dsh: ["src", "bin", "test", "."],
}
const WORKSPACE_CONFIG_ROOTS = { dsh: ["."] }
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "skills", ".git"])
const PACKAGE_IDS = ["core", "opencode", "codex", "dsh", "pi"]

function collectFiles(relativeDirectory, extensions) {
  const absoluteDirectory = path.join(ROOT, relativeDirectory)
  const collected = []
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        walk(path.join(directory, entry.name))
        continue
      }
      if (!entry.isFile() || !extensions.has(path.extname(entry.name))) continue
      collected.push(
        path.relative(ROOT, path.join(directory, entry.name)).split(path.sep).join("/")
      )
    }
  }
  if (fs.existsSync(absoluteDirectory)) walk(absoluteDirectory)
  return collected
}

export function declaredWorkspaceSourceRoots() {
  return Object.keys(WORKSPACE_SOURCE_ROOTS)
}

export function authoredSourceFiles() {
  const files = new Set()
  for (const root of GLOBAL_SOURCE_ROOTS) {
    for (const file of collectFiles(root, CODE_EXTENSIONS)) files.add(file)
  }
  for (const [workspace, roots] of Object.entries(WORKSPACE_SOURCE_ROOTS)) {
    for (const root of roots) {
      for (const file of collectFiles(
        path.posix.join("packages", workspace, root),
        CODE_EXTENSIONS
      )) {
        files.add(file)
      }
    }
  }
  return [...files].sort()
}

export function authoredConfigFiles() {
  const files = new Set()
  for (const [workspace, roots] of Object.entries(WORKSPACE_CONFIG_ROOTS)) {
    for (const root of roots) {
      for (const file of collectFiles(
        path.posix.join("packages", workspace, root),
        CONFIG_EXTENSIONS
      )) {
        files.add(file)
      }
    }
  }
  return [...files].sort()
}

export function formatScriptPatterns(scriptName, expectedFlag) {
  const tokens = MANIFEST.scripts[scriptName].trim().split(/\s+/)
  if (tokens.shift() !== "prettier") throw new Error(`${scriptName} must invoke prettier`)
  if (tokens.shift() !== expectedFlag) throw new Error(`${scriptName} must pass ${expectedFlag}`)
  return tokens.map((token) => token.replace(/^['"]|['"]$/g, ""))
}

export function coveredFiles(patterns) {
  const covered = new Set()
  for (const pattern of patterns) {
    for (const match of fs.globSync(pattern, { cwd: ROOT })) {
      covered.add(match.split(path.sep).join("/"))
    }
  }
  return covered
}

export const WRITE_PATTERNS = formatScriptPatterns("format", "--write")
export const CHECK_PATTERNS = formatScriptPatterns("format:check", "--check")
export const CHECK_COVERED = coveredFiles(CHECK_PATTERNS)

export function missingFromGate(files, covered = CHECK_COVERED) {
  return files.filter((file) => !covered.has(file))
}

export function contractDifferentialViolations(samples, { schema, runtimeValidate }) {
  const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema)
  const violations = []
  for (const sample of samples) {
    const schemaAccepts = validate(sample.request)
    let runtimeError
    try {
      runtimeError = runtimeValidate(sample.request)
    } catch (error) {
      runtimeError = error
    }
    const runtimeAccepts = runtimeError === undefined || runtimeError === null
    if (schemaAccepts !== runtimeAccepts) {
      violations.push(
        `${sample.name}: schema ${schemaAccepts ? "accepts" : "rejects"}, runtime ${runtimeAccepts ? "accepts" : "rejects"}`
      )
      continue
    }
    if (!runtimeAccepts && runtimeError?.code !== "invalid_request") {
      violations.push(`${sample.name}: unexpected runtime error code ${runtimeError?.code}`)
    }
    if (!runtimeAccepts && sample.error !== undefined && runtimeError?.message !== sample.error) {
      violations.push(
        `${sample.name}: expected error ${JSON.stringify(sample.error)}, received ${JSON.stringify(runtimeError?.message)}`
      )
    }
  }
  return violations
}

const SURFACE_ENTRYPOINTS = {
  core: { ".": "packages/core/src/index.js" },
  opencode: { ".": "packages/opencode/src/index.js" },
  codex: { ".": "packages/codex/src/setup.js" },
  pi: { ".": "packages/pi/src/extension.js" },
  dsh: {
    ".": "packages/dsh/src/host/index.ts",
    "./client": "packages/dsh/src/client/index.ts",
    "./typert": "packages/dsh/src/host/typert.ts",
    "./doctor": "packages/dsh/bin/doctor.js",
    "./cordis.patch.yml": null,
    "./package.json": null,
  },
}

function hasModifier(node, kind) {
  return node.modifiers?.some((modifier) => modifier.kind === kind) === true
}

function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text]
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap((element) =>
      ts.isBindingElement(element) ? bindingNames(element.name) : []
    )
  }
  return []
}

function resolveSourceModule(specifier, fromFile) {
  if (!specifier.startsWith(".")) {
    throw new Error(`External star export is not inventoryable: ${specifier} from ${fromFile}`)
  }
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [base]
  if ([".js", ".mjs"].includes(path.extname(base))) {
    const withoutExtension = base.slice(0, -path.extname(base).length)
    candidates.push(`${withoutExtension}.ts`, `${withoutExtension}.tsx`)
  }
  for (const extension of [".ts", ".tsx", ".js", ".mjs"]) {
    candidates.push(`${base}${extension}`, path.join(base, `index${extension}`))
  }
  const resolved = candidates.find(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()
  )
  if (!resolved) throw new Error(`Cannot resolve export ${specifier} from ${fromFile}`)
  return resolved
}

function sourceExports(filePath, seen = new Set()) {
  const canonical = path.resolve(filePath)
  if (seen.has(canonical)) return []
  seen.add(canonical)
  const scriptKind = canonical.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : canonical.endsWith(".ts")
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS
  const source = ts.createSourceFile(
    canonical,
    fs.readFileSync(canonical, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  )
  const names = new Set()
  const add = (name, typeOnly = false) => names.add(typeOnly ? `type:${name}` : name)

  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (!statement.exportClause) {
        const target = resolveSourceModule(statement.moduleSpecifier.text, canonical)
        for (const name of sourceExports(target, seen)) add(name)
        continue
      }
      if (ts.isNamespaceExport(statement.exportClause)) {
        add(statement.exportClause.name.text, statement.isTypeOnly)
        continue
      }
      for (const element of statement.exportClause.elements) {
        add(element.name.text, statement.isTypeOnly || element.isTypeOnly)
      }
      continue
    }
    if (ts.isExportAssignment(statement)) {
      if (!statement.isExportEquals) add("default")
      continue
    }
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    if (!exported) continue
    const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
    if (isDefault) add("default")
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNames(declaration.name)) add(name)
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name &&
      !isDefault
    ) {
      add(statement.name.text)
    } else if (
      (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
      statement.name
    ) {
      add(statement.name.text, true)
    }
  }
  return [...names].sort()
}

function sortedObject(value) {
  return Object.fromEntries(
    Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right))
  )
}

function resolveLockDependency(packages, fromKey, name) {
  let directory = fromKey
  while (true) {
    const candidate = directory
      ? path.posix.join(directory, "node_modules", name)
      : path.posix.join("node_modules", name)
    if (packages[candidate]) return candidate
    if (!directory) return undefined
    const parent = path.posix.dirname(directory)
    directory = parent === "." ? "" : parent
  }
}

function linkedLockKey(packages, key) {
  const entry = packages[key]
  return entry?.link ? entry.resolved : key
}

function productionClosure(root) {
  const { packages } = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"))
  const visited = new Set()
  const visit = (initialKey) => {
    const key = linkedLockKey(packages, initialKey)
    if (visited.has(key)) return
    visited.add(key)
    const entry = packages[key]
    if (!entry) throw new Error(`Missing lockfile package ${key}`)
    const groups = [
      [entry.dependencies, true],
      [entry.optionalDependencies, true],
      [entry.peerDependencies, false],
    ]
    for (const [dependencies, required] of groups) {
      for (const name of Object.keys(dependencies ?? {}).sort()) {
        const dependencyKey = resolveLockDependency(packages, key, name)
        if (!dependencyKey) {
          if (required) throw new Error(`Cannot resolve ${name} from ${key}`)
          continue
        }
        visit(dependencyKey)
      }
    }
  }
  for (const id of PACKAGE_IDS) visit(`packages/${id}`)

  return [...visited]
    .filter((key) => key.includes("node_modules/"))
    .map((key) => {
      const entry = packages[key]
      const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length)
      return `${key}:${name}@${entry.version ?? "unversioned"}`
    })
    .sort()
}

export function collectSurfaceInventory(root = ROOT) {
  const packages = {}
  for (const id of PACKAGE_IDS) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "packages", id, "package.json"), "utf8")
    )
    // Internal workspace pins are aligned by the release version setter and
    // asserted by documentation.test.js; the surface budget tracks dependency
    // names, not the release number that changes on every version bump.
    const dependencies = sortedObject(manifest.dependencies)
    for (const name of Object.keys(dependencies)) {
      if (name.startsWith("@omagents/")) dependencies[name] = "workspace"
    }
    packages[id] = {
      exports: Object.fromEntries(
        Object.entries(SURFACE_ENTRYPOINTS[id]).map(([subpath, entrypoint]) => [
          subpath,
          entrypoint ? sourceExports(path.join(root, entrypoint)) : [],
        ])
      ),
      manifest: {
        main: manifest.main ?? null,
        types: manifest.types ?? null,
        exports: manifest.exports ?? null,
        bin: sortedObject(manifest.bin),
        files: manifest.files === undefined ? null : [...manifest.files].sort(),
        dependencies,
        peerDependencies: sortedObject(manifest.peerDependencies),
      },
    }
  }
  return { packages, productionClosure: productionClosure(root) }
}

function surfaceDifferences(expected, actual, location = "surface") {
  if (Object.is(expected, actual)) return []
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const expectedSet = new Set(expected.map((entry) => JSON.stringify(entry)))
    const actualSet = new Set(actual.map((entry) => JSON.stringify(entry)))
    const differences = []
    for (const entry of actualSet) {
      if (!expectedSet.has(entry)) differences.push(`${location}: unreviewed addition ${entry}`)
    }
    for (const entry of expectedSet) {
      if (!actualSet.has(entry)) differences.push(`${location}: unreviewed removal ${entry}`)
    }
    return differences
  }
  if (
    expected !== null &&
    actual !== null &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
      .sort()
      .flatMap((key) => {
        if (!(key in expected)) return [`${location}.${key}: unreviewed addition`]
        if (!(key in actual)) return [`${location}.${key}: unreviewed removal`]
        return surfaceDifferences(expected[key], actual[key], `${location}.${key}`)
      })
  }
  return [`${location}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`]
}

export function surfaceBudgetViolations(baseline, current) {
  return surfaceDifferences(baseline, current)
}

const COMPLEXITY_HOTSPOTS = {
  "packages/core/src/lsp/request-contract.js": ["validateLspRequest"],
  "packages/opencode/src/parallel.js": ["routeV2Event"],
  "packages/core/src/job-board/job-board.js": [
    "#prepareLaunch",
    "mergeReaping",
    "#validateRetryLinkage",
  ],
  "packages/core/src/lsp/edits.js": ["applyUnderRootLock"],
  "packages/core/src/research-result.js": ["validateResearchCompletionManifest"],
  "packages/core/src/research-dispatch.js": ["prepareDispatch"],
  "packages/core/src/storage/schema.js": ["validateSegment"],
  "packages/pi/src/board.js": ["settle"],
}

function namedFunction(source, functionName) {
  let found
  const visit = (node) => {
    if (found) return
    if (
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
      node.name?.getText(source) === functionName
    ) {
      found = node
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function complexityOfFunction(source, node) {
  let complexity = 1
  const visit = (current) => {
    if (current !== node && ts.isFunctionLike(current)) return
    if (
      ts.isIfStatement(current) ||
      ts.isConditionalExpression(current) ||
      ts.isForStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isForOfStatement(current) ||
      ts.isWhileStatement(current) ||
      ts.isDoStatement(current) ||
      ts.isCaseClause(current) ||
      ts.isCatchClause(current)
    ) {
      complexity += 1
    }
    if (
      ts.isBinaryExpression(current) &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(current.operatorToken.kind)
    ) {
      complexity += 1
    }
    ts.forEachChild(current, visit)
  }
  visit(node)
  return complexity
}

export function measureCyclomaticComplexity(sourceText, functionName) {
  const source = ts.createSourceFile(
    "complexity-fixture.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const node = namedFunction(source, functionName)
  if (!node?.body) throw new Error(`Cannot measure missing function ${functionName}`)
  return complexityOfFunction(source, node.body)
}

export function measureComplexityHotspots(root = ROOT) {
  const measurements = {}
  for (const [file, functionNames] of Object.entries(COMPLEXITY_HOTSPOTS)) {
    const sourceText = fs.readFileSync(path.join(root, file), "utf8")
    for (const functionName of functionNames) {
      measurements[`${file}:${functionName}`] = measureCyclomaticComplexity(
        sourceText,
        functionName
      )
    }
  }
  return measurements
}

export function complexityRatchetViolations(baseline, current) {
  const violations = []
  for (const hotspot of [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort()) {
    if (!Number.isInteger(baseline[hotspot])) {
      violations.push(`${hotspot}: missing ratchet baseline`)
      continue
    }
    if (!Number.isInteger(current[hotspot])) {
      violations.push(`${hotspot}: missing complexity measurement`)
      continue
    }
    if (current[hotspot] > baseline[hotspot]) {
      violations.push(
        `${hotspot}: complexity increased from ${baseline[hotspot]} to ${current[hotspot]} (maximum ${baseline[hotspot]})`
      )
    }
  }
  return violations
}

function providerVisible(value) {
  return JSON.stringify(value, (key, entry) => (key === "timestamp" ? undefined : entry))
}

function markerCount(value, marker) {
  return JSON.stringify(value).split(marker).length - 1
}

export function cacheInvariantViolations({
  history,
  insertNote,
  injectContract,
  appendPolicy,
  contractMarker,
  policyMarker,
}) {
  const violations = []
  const contracted = injectContract(history)?.messages ?? history
  const first = insertNote(contracted, "OUTCOME A")
  const second = insertNote(contracted, "OUTCOME B")
  if (providerVisible(first.slice(0, -1)) !== providerVisible(second.slice(0, -1))) {
    violations.push("history-prefix: a Board update changed the retained history prefix")
  }
  if (providerVisible(first.slice(0, -1)) !== providerVisible(contracted.slice(0, -1))) {
    violations.push("history-prefix: Board insertion changed an earlier request message")
  }
  const tail = first.at(-1)
  const firstPart = Array.isArray(tail?.content) ? tail.content[0] : undefined
  if (tail?.role !== "user" || firstPart?.text !== "OUTCOME A") {
    violations.push("board-note-tail: the Board note is not the first part of the final user turn")
  }

  const repeatedContract = injectContract(contracted)
  if (
    repeatedContract !== undefined &&
    providerVisible(repeatedContract.messages) !== providerVisible(contracted)
  ) {
    violations.push("contract-marker-idempotence: a repeated injection changed the contract")
  }
  if (markerCount(contracted, contractMarker) !== 1) {
    violations.push("contract-marker-idempotence: the contract marker is missing or duplicated")
  }

  const firstPolicy = appendPolicy("resident prefix")
  const secondPolicy = appendPolicy(firstPolicy)
  if (!firstPolicy.startsWith("resident prefix")) {
    violations.push("history-prefix: the resident policy displaced the system-prompt prefix")
  }
  if (firstPolicy !== secondPolicy || markerCount(secondPolicy, policyMarker) !== 1) {
    violations.push("policy-marker-idempotence: the policy marker is missing or duplicated")
  }
  return violations
}

const REQUIRED_RELEASE_TESTS = [
  "version setter refuses an existing release lease",
  "version setter rolls back every file when a staged replacement fails",
  "release checker rejects a second concurrent run",
  "publish workflow serializes each tag without cancelling an in-flight publish",
  "pack manifest readback rejects a missing or tampered tarball",
  "publisher confirms the exact Core registry version before publishing hosts",
  "resume skips registry-verified packages and never republishes them",
  "offline seal verification fails closed on stale fingerprints and incomplete cache entries",
  "every release and verification gate entry point is in the deterministic source fingerprint",
]

export function releaseIntegrityEvidenceViolations({ releaseTest, workflow, checker }) {
  const violations = REQUIRED_RELEASE_TESTS.filter((name) => !releaseTest.includes(name)).map(
    (name) => `missing release fault-injection evidence: ${name}`
  )
  if (!/^concurrency:\r?$/m.test(workflow) || !/cancel-in-progress:\s*false/.test(workflow)) {
    violations.push(
      "unsafe release concurrency: the tag workflow must serialize without cancellation"
    )
  }
  if (!/await runStep\(\["test"\]\)/.test(checker)) {
    violations.push("release gate no longer runs npm test and its architecture-governance suite")
  }
  return violations
}

function lockedDirectDependency(root, workspace, name) {
  const { packages } = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"))
  const workspaceKey = `packages/${workspace}`
  const key = resolveLockDependency(packages, workspaceKey, name)
  if (!key) throw new Error(`Cannot resolve direct dependency ${name} from ${workspaceKey}`)
  const target = linkedLockKey(packages, key)
  return packages[target]
}

function parseNpxSpec(spec) {
  const separator = spec.lastIndexOf("@")
  if (separator <= 0) return { name: spec, version: null, exact: false }
  const name = spec.slice(0, separator)
  const version = spec.slice(separator + 1)
  const exact =
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
      version
    )
  return { name, version: exact ? version : null, exact }
}

export function collectSupplyChainInventory(root = ROOT) {
  const dependencies = new Map()
  for (const id of PACKAGE_IDS) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "packages", id, "package.json"), "utf8")
    )
    for (const [field, suffix] of [
      ["dependencies", ""],
      ["peerDependencies", " (peer)"],
    ]) {
      for (const name of Object.keys(manifest[field] ?? {}).sort()) {
        const locked = lockedDirectDependency(root, id, name)
        const internal = name.startsWith("@omagents/")
        const current = dependencies.get(name) ?? {
          name,
          version: internal ? "workspace" : (locked.version ?? null),
          sources: [],
        }
        if (!internal && current.version !== (locked.version ?? null)) current.version = null
        current.sources.push(`packages/${id}/package.json${suffix}`)
        dependencies.set(name, current)
      }
    }
  }

  const npx = []
  const servers = resolveMcpServers({ env: {} })
  for (const [server, definition] of Object.entries(servers)) {
    const command = definition.command
    if (!Array.isArray(command) || !/^npx(?:\.cmd)?$/.test(path.basename(command[0] ?? ""))) {
      continue
    }
    const spec = command.slice(1).find((argument) => argument !== "-y" && !argument.startsWith("-"))
    if (!spec) {
      npx.push({ name: server, spec: "", version: null, exact: false, source: `mcp:${server}` })
      continue
    }
    npx.push({ ...parseNpxSpec(spec), spec, source: `mcp:${server}` })
  }
  return {
    dependencies: [...dependencies.values()].sort((left, right) =>
      left.name.localeCompare(right.name)
    ),
    npx: npx.sort((left, right) => left.name.localeCompare(right.name)),
  }
}

const ADVISORY_STATES = new Set(["internal", "no-direct-advisory", "affected", "not-inventoried"])

export function supplyChainViolations(inventory, baseline) {
  const violations = []
  const entries = [...inventory.dependencies, ...inventory.npx]
  const names = new Set(entries.map((entry) => entry.name))
  for (const entry of entries) {
    const record = baseline.packages[entry.name]
    if (!record) {
      violations.push(`${entry.name}: missing version and advisory record`)
      continue
    }
    if (entry.version && record.version !== entry.version) {
      violations.push(
        `${entry.name}: expected version ${record.version}, received ${entry.version}`
      )
    }
    if (!ADVISORY_STATES.has(record.advisoryState)) {
      violations.push(`${entry.name}: unresolved advisory state ${record.advisoryState}`)
    }
    if (record.advisoryState === "affected" && record.advisories?.length === 0) {
      violations.push(`${entry.name}: affected advisory record has no advisory identifiers`)
    }
    if (record.advisoryState === "not-inventoried" && !record.reason) {
      violations.push(`${entry.name}: not-inventoried advisory state needs an explicit reason`)
    }
  }
  for (const name of Object.keys(baseline.packages)) {
    if (!names.has(name)) violations.push(`${name}: stale supply-chain record`)
  }
  for (const entry of inventory.dependencies) {
    if (!entry.version)
      violations.push(`${entry.name}: direct runtime dependency has no locked version`)
  }
  for (const entry of inventory.npx) {
    if (!entry.exact || !entry.version) {
      const acceptance = baseline.riskAcceptances[entry.name]
      if (!acceptance?.owner || !acceptance?.rationale) {
        violations.push(`${entry.name}: unpinned npx entry has no explicit risk acceptance`)
      }
    }
  }
  return violations
}

/**
 * Every host must make an explicit Board-ownership decision, and the decision
 * must match the adapter. This is the enforceable half of "a new host is a
 * manifest plus an evidence provider": adding a host without an entry, or
 * switching ownership without updating the entry, fails the gate.
 */
export function hostOnboardingViolations({ baseline, manifests, root = ROOT }) {
  const violations = []
  const hosts = new Set(manifests.map((manifest) => manifest.host))
  for (const host of hosts) {
    if (!baseline[host]) {
      violations.push(
        `host ${host}: no onboarding entry (declare service/direct/memory/session/none ownership, adapter, and tests)`
      )
    }
  }
  const adapters = new Set()
  for (const [host, entry] of Object.entries(baseline)) {
    if (!hosts.has(host)) violations.push(`baseline host ${host}: absent from HOST_MANIFESTS`)
    adapters.add(entry.adapter)
    const adapterPath = path.join(root, entry.adapter)
    if (!fs.existsSync(adapterPath)) {
      violations.push(`${host}: adapter ${entry.adapter} does not exist`)
      continue
    }
    const text = fs.readFileSync(adapterPath, "utf8")
    if (entry.ownership === "service") {
      if (!text.includes("createBoardServiceClient")) {
        violations.push(`${host}: a service host adapter must use createBoardServiceClient`)
      }
      const tests = entry.tests ?? []
      if (tests.length === 0)
        violations.push(`${host}: a service host must name its shared-Board tests`)
      for (const test of tests) {
        if (!fs.existsSync(path.join(root, test))) violations.push(`${host}: missing test ${test}`)
      }
    } else if (["direct", "memory", "session"].includes(entry.ownership)) {
      if (text.includes("createBoardServiceClient")) {
        violations.push(
          `${host}: a ${entry.ownership}-ownership adapter must not use the Board Service client`
        )
      }
      if (entry.ownership === "session" && !text.includes("openSessionBoard")) {
        violations.push(`${host}: a session-ownership adapter must use openSessionBoard`)
      }
      for (const test of entry.tests ?? []) {
        if (!fs.existsSync(path.join(root, test))) violations.push(`${host}: missing test ${test}`)
      }
    } else if (entry.ownership !== "none") {
      violations.push(`${host}: ownership must be one of service, direct, memory, session, none`)
    }
  }
  const hostPackages = ["opencode", "codex", "dsh", "pi"]
  for (const id of hostPackages) {
    for (const file of collectFiles(
      `packages/${id}/src`,
      new Set([".js", ".mjs", ".ts", ".tsx"])
    )) {
      if (!fs.readFileSync(path.join(root, file), "utf8").includes("createBoardServiceClient"))
        continue
      if (!adapters.has(file)) {
        violations.push(`${file}: imports the Board Service client without a host onboarding entry`)
      }
    }
  }
  return violations
}
