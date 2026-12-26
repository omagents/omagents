import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { ARTIFACT_ROOT, run } from "./pack-all.js"
import { prepareCleanRoom } from "./packed-harness.js"

const HOST_PROBE = String.raw`
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const hostProject = process.cwd()
const home = process.env.HOME
const installed = (name) => path.join(hostProject, "node_modules", ...name.split("/"))
const corePackage = installed("@omagents/core")
const core = await import("@omagents/core")
const corePaths = core.getCorePaths()
assert.equal(fs.realpathSync(corePaths.root), fs.realpathSync(corePackage))
assert.ok(corePaths.superpowersDir)
assert.ok(fs.realpathSync(corePaths.superpowersDir).startsWith(fs.realpathSync(corePackage) + path.sep), "Superpowers must resolve from Core's bundled dependency, not host hoisting")
for (const asset of [corePaths.skillsDir, corePaths.hooksDir, corePaths.mcpCatalogPath, corePaths.searchProxyDir, corePaths.searchProxyEntry]) {
  assert.equal(fs.existsSync(asset), true, asset)
}
const searchProxyModules = ["backends.mjs", "errors.mjs", "index.mjs", "remote-client.mjs", "router.mjs", "stdio-server.mjs"]
function assertCompleteSearchProxy(directory, sourceDirectory = directory) {
  assert.deepEqual(fs.readdirSync(directory).sort(), [...searchProxyModules].sort())
  for (const name of searchProxyModules) {
    assert.equal(fs.readFileSync(path.join(directory, name), "utf8"), fs.readFileSync(path.join(sourceDirectory, name), "utf8"), name)
  }
}
function assertSearchProxyHandshake(entry) {
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "packed-probe", version: "1.0.0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]
  const npmCache = path.join(home, "nonexistent npm cache")
  assert.equal(fs.existsSync(npmCache), false)
  const result = spawnSync(process.execPath, [entry], {
    input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
    env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "", npm_config_cache: npmCache, NPM_CONFIG_CACHE: npmCache, OMAGENTS_SEARCH_PROVIDER: "auto", EXA_API_KEY: "", KEENABLE_API_KEY: "", YDC_API_KEY: "" },
  })
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message)
  assert.equal(result.stderr, "")
  const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(responses.length, 2)
  assert.equal(responses[0].result.protocolVersion, "2025-06-18")
  assert.deepEqual(responses[1].result.tools.map((tool) => tool.name), ["search", "fetch"])
}
assertCompleteSearchProxy(corePaths.searchProxyDir)
assertSearchProxyHandshake(corePaths.searchProxyEntry)

const definitions = core.listSkillDefinitions({ host: "dsh" })
assert.equal(definitions.filter((skill) => skill.source === "omagents").length, 16)
assert.equal(definitions.filter((skill) => skill.source === "superpowers").length, 15)
for (const definition of definitions) {
  const rendered = core.renderSkillForHost(definition, "dsh")
  assert.equal(fs.existsSync(rendered.path), true)
  assert.ok(rendered.content.length > 0)
  assert.doesNotMatch(rendered.content, /subagent\([^\n)]*\bbackground\s*:/i)
  assert.doesNotMatch(rendered.content, /OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS/)
}

const effectiveCatalogs = new Map()
for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh", "pi"]) {
  const renderedSkills = core
    .listSkillDefinitions({ host })
    .map((definition) => core.renderSkillForHost(definition, host))
  assert.equal(renderedSkills.length, 31, host + " must render exactly 31 skills")
  assert.equal(new Set(renderedSkills.map((skill) => skill.id)).size, 31, host + " IDs must be unique")
  for (const rendered of renderedSkills) {
    assert.equal(rendered.description, rendered.frontmatter.description, host + "/" + rendered.id + " effective description")
    assert.ok(rendered.description, host + "/" + rendered.id + " must have an effective description")
  }
  effectiveCatalogs.set(host, new Map(renderedSkills.map((skill) => [skill.id, skill])))
}
function expectedSkill(host, id) {
  const expected = effectiveCatalogs.get(host).get(id)
  assert.ok(expected, host + " is missing expected skill " + id)
  return expected
}
function assertEffectiveDocument(content, expected, label) {
  const delivered = core.parseSkillFrontmatter(content)
  assert.deepEqual(delivered.frontmatter, expected.frontmatter, label + " effective frontmatter")
  assert.equal(delivered.frontmatter.description, expected.description, label + " effective description")
}
function assertEffectiveInfo(info, expected, label) {
  assert.equal(info.name, expected.frontmatter.name, label + " effective name")
  assert.equal(info.description, expected.frontmatter.description, label + " effective description")
}
const brainstormingSource = path.join(corePaths.superpowersDir, "skills", "brainstorming")
const brainstormingAssets = ["builder-check-prompt.md", "visual-companion.md", "scripts/helper.js"]
function assertBrainstormingResources(deliveredRoot, label) {
  assert.equal(fs.lstatSync(deliveredRoot).isDirectory(), true, label + " resource root must be a directory")
  assert.equal(fs.lstatSync(deliveredRoot).isSymbolicLink(), false, label + " resource root must not be a symlink")
  const canonicalRoot = fs.realpathSync(deliveredRoot)
  for (const relative of brainstormingAssets) {
    const delivered = path.join(deliveredRoot, ...relative.split("/"))
    assert.equal(fs.lstatSync(delivered).isFile(), true, label + "/" + relative + " must be a regular file")
    assert.equal(fs.lstatSync(delivered).isSymbolicLink(), false, label + "/" + relative + " must not be a symlink")
    const canonicalDelivered = fs.realpathSync(delivered)
    const containment = path.relative(canonicalRoot, canonicalDelivered)
    assert.ok(containment && !containment.startsWith(".." + path.sep) && !path.isAbsolute(containment), label + "/" + relative + " must stay beneath its resource root")
    assert.deepEqual(
      fs.readFileSync(delivered),
      fs.readFileSync(path.join(brainstormingSource, ...relative.split("/"))),
      label + "/" + relative + " must preserve the upstream bytes"
    )
  }
}
assert.equal(core.getVenvPython("C:\\release\\.venvs\\omagents", "win32"), "C:\\release\\.venvs\\omagents\\Scripts\\python.exe")
assert.equal(core.getVenvPython("/opt/release", "linux"), path.join("/opt/release", "bin", "python"))

const opencode = await import("@omagents/omagents")
assert.equal(opencode.default.id, "omagents")
const storage = path.join(home, "v1-storage")
fs.mkdirSync(storage, { recursive: true })
const v1 = await opencode.default.server({
  directory: hostProject,
  omagents: {
    jobStorePath: path.join(storage, "jobs.json"),
    tuiStatePath: path.join(storage, "tui.json"),
    ensureBaseEnvironment: async () => ({ status: "isolated" }),
  },
})
const v1Config = { skills: { paths: [] }, mcp: {} }
await v1.config(v1Config)
await v1.dispose?.()
assert.equal(v1Config.skills.paths.length, 1, "V1 must register only its materialized catalog")
const v1Directory = v1Config.skills.paths[0]
const coreVersion = JSON.parse(fs.readFileSync(path.join(corePackage, "package.json"), "utf8")).version
const v1VersionRoot = path.join(storage, "rendered-skills", coreVersion)
assert.equal(path.dirname(v1Directory), v1VersionRoot)
assert.match(path.basename(v1Directory), /^[a-f0-9]{64}$/)
const versionEntries = fs.readdirSync(v1VersionRoot, { withFileTypes: true })
const digestGenerations = versionEntries.filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
assert.equal(digestGenerations.length, 1, "exactly one versioned content-digest generation is published")
assert.equal(digestGenerations[0].name, path.basename(v1Directory))
assert.equal(versionEntries.some((entry) => entry.name.startsWith(".staging-") || entry.name.startsWith(".invalid-") || entry.name.endsWith(".lock")), false, "no temporary generation remains registered or on disk")
for (const entry of v1Config.skills.paths) {
  assert.equal(fs.realpathSync(entry).startsWith(fs.realpathSync(corePackage) + path.sep), false, "V1 must not register raw bundled skill paths")
}

const v1Definitions = core.listSkillDefinitions({ host: "opencode-v1" })
assert.equal(v1Definitions.length, 31)
const v1Ids = v1Definitions.map((definition) => definition.id).sort()
const manifest = JSON.parse(fs.readFileSync(path.join(v1Directory, ".manifest.json"), "utf8"))
assert.equal(manifest.schemaVersion, 2)
assert.equal(manifest.coreVersion, coreVersion)
assert.equal(manifest.host, "opencode-v1")
assert.equal(manifest.contentDigest, path.basename(v1Directory))
assert.deepEqual(Object.keys(manifest.skills).sort(), v1Ids)
const expectedV1Files = [".manifest.json", ...v1Ids.map((id) => id + "/SKILL.md"), ...Object.keys(manifest.resources)].sort()
const expectedV1Directories = new Set()
for (const relative of expectedV1Files) {
  const parts = relative.split("/")
  for (let index = 1; index < parts.length; index += 1) expectedV1Directories.add(parts.slice(0, index).join("/"))
}
const actualV1Files = []
const actualV1Directories = []
const walkV1 = (directory, relativeDirectory = "") => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name)
    const relative = relativeDirectory ? relativeDirectory + "/" + entry.name : entry.name
    assert.equal(entry.isSymbolicLink(), false, relative + " must not be a symlink")
    if (entry.isDirectory()) {
      actualV1Directories.push(relative)
      walkV1(absolute, relative)
    } else {
      assert.equal(entry.isFile(), true, relative + " must be a regular file")
      actualV1Files.push(relative)
    }
  }
}
walkV1(v1Directory)
assert.deepEqual(actualV1Files.sort(), expectedV1Files)
assert.deepEqual(actualV1Directories.sort(), [...expectedV1Directories].sort())
for (const definition of v1Definitions) {
  const skill = manifest.skills[definition.id]
  assert.equal(skill.source, definition.source, definition.id + " source")
  const content = fs.readFileSync(path.join(v1Directory, definition.id, "SKILL.md"), "utf8")
  assert.equal(skill.digest, crypto.createHash("sha256").update(content, "utf8").digest("hex"), definition.id + " digest")
  assertEffectiveDocument(content, expectedSkill("opencode-v1", definition.id), "OpenCode V1/" + definition.id)
}
for (const [relative, digest] of Object.entries(manifest.resources)) {
  const content = fs.readFileSync(path.join(v1Directory, ...relative.split("/")))
  assert.equal(digest, crypto.createHash("sha256").update(content).digest("hex"), relative + " digest")
}
assertBrainstormingResources(path.join(v1Directory, "brainstorming"), "OpenCode V1 cache")
assert.ok(v1Config.mcp.context7)
assert.ok(v1Config.mcp.websearch)

const captured = { skills: [], mcps: {}, tools: new Map(), commands: [] }
const ctx = {
  location: { directory: hostProject },
  omagents: {
    jobStorePath: path.join(storage, "v2-jobs.json"),
    tuiStatePath: path.join(storage, "v2-tui.json"),
    ensureBaseEnvironment: async () => ({ status: "isolated" }),
  },
  skill: { transform: async (cb) => cb({ add: (skill) => captured.skills.push(skill), get: () => undefined, list: () => [] }) },
  mcp: { transform: async (cb) => cb({ get: (name) => captured.mcps[name], set: (name, config) => { captured.mcps[name] = config } }) },
  tool: {
    transform: async (cb) => cb({ add: (tool) => captured.tools.set(tool.name, tool), namespace: () => {} }),
    hook: async () => {},
  },
  session: {
    hook: async () => {},
    get: async ({ sessionID }) => ({ id: sessionID }),
    prompt: async () => {},
    interrupt: async () => {},
  },
  shell: { hook: async () => {} },
  command: { list: async () => [], transform: async (cb) => cb({ add: (command) => captured.commands.push(command) }) },
  event: { subscribe: () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => {}) } }) },
}
const cleanup = await opencode.default.setup(ctx)
assert.equal(captured.skills.length, 31, "OpenCode V2 must register exactly 31 skills")
assert.deepEqual(captured.skills.map((skill) => skill.id).sort(), [...effectiveCatalogs.get("opencode-v2").keys()].sort())
for (const skill of captured.skills) {
  const expected = expectedSkill("opencode-v2", skill.id)
  assertEffectiveInfo(skill, expected, "OpenCode V2 info/" + skill.id)
  assert.equal(skill.content, expected.body, "OpenCode V2/" + skill.id + " must deliver the effective rendered body")
  assert.equal(skill.path, expected.path, "OpenCode V2/" + skill.id + " must preserve its selected resource path")
  assert.equal(fs.lstatSync(skill.path).isFile(), true, "OpenCode V2/" + skill.id + " path must be a regular file")
}
const v2Brainstorming = captured.skills.find((skill) => skill.id === "brainstorming")
assertBrainstormingResources(path.dirname(v2Brainstorming.path), "OpenCode V2 info/path")
assert.ok(captured.tools.has("parallel_status"))
assert.ok(captured.tools.has("cancel_task"))
assert.ok(captured.commands.some((command) => command.name === "ps"))
assert.ok(captured.mcps.context7)
if (typeof cleanup === "function") await cleanup()

// These direct imports are inert package-surface checks. They do not construct
// a controller, activate a parent, or inject a candidate port into setupV2().
const coreDurableModules = {
  "src/job-board/event-payload.js": {
    buildSemanticPayload: "function",
    canonicalJson: "function",
    normalizeEventError: "function",
    parseEventSegment: "function",
    renderEventSegment: "function",
  },
  "src/job-board/checkpoint.js": {
    buildCheckpoint: "function",
    checkpointShardKey: "function",
    validateCheckpoint: "function",
  },
}
for (const [relativePath, expectedExports] of Object.entries(coreDurableModules)) {
  const imported = await import(pathToFileURL(path.join(corePackage, relativePath)).href)
  for (const [name, type] of Object.entries(expectedExports)) {
    assert.equal(typeof imported[name], type, relativePath + " must export " + name)
    assert.equal(core[name], imported[name], "Core root export " + name + " must match its module")
  }
}

function assertOpenCodePackageRootSurface(openCode, durableModules) {
  assert.deepEqual(Object.keys(openCode).sort(), ["OmagentsPlugin", "default"], "packed OpenCode root must expose exactly default and OmagentsPlugin")
  assert.deepEqual(Object.keys(openCode.default).sort(), ["id", "server", "setup"], "packed OpenCode descriptor must expose exactly id, server, and setup")
  const candidateValues = new Set(durableModules.flatMap((imported) => Object.values(imported)))
  const rootValues = Object.entries(openCode).concat(Object.entries(openCode.default).map(([name, value]) => ["default." + name, value]))
  for (const [name, value] of rootValues) {
    assert.equal(candidateValues.has(value), false, "packed OpenCode root must not expose candidate value " + name)
  }
  for (const imported of durableModules) {
    for (const name of Object.keys(imported)) {
      assert.equal(name in openCode, false, "packed OpenCode root must not expose candidate " + name)
    }
  }
}
const probeServer = async () => {}
const probeSetup = async () => {}
const probeCandidate = () => {}
const validProbeRoot = { default: { id: "omagents", server: probeServer, setup: probeSetup }, OmagentsPlugin: probeServer }
const probeCandidateModules = [{ createDurableV2Controller: probeCandidate }]
assert.doesNotThrow(() => assertOpenCodePackageRootSurface(validProbeRoot, probeCandidateModules))
for (const invalidRoot of [
  { ...validProbeRoot, activate: probeCandidate },
  { default: { ...validProbeRoot.default, activate: probeCandidate }, OmagentsPlugin: probeServer },
  { default: { ...validProbeRoot.default, setup: probeCandidate }, OmagentsPlugin: probeServer },
]) {
  assert.throws(() => assertOpenCodePackageRootSurface(invalidRoot, probeCandidateModules))
}

const openCodePackage = installed("@omagents/omagents")
const openCodeDurableModules = {
  "src/durable-v2/checkpoint-adapter.js": { createCheckpointAdapter: "function" },
  "src/durable-v2/controller.js": { createDurableV2Controller: "function" },
  "src/durable-v2/host-port.js": { assertCandidateHostPort: "function" },
  "src/durable-v2/instructions.js": { DURABLE_V2_SYSTEM_PROMPT: "string" },
  "src/durable-v2/request-proof.js": {
    classifyCandidateFailure: "function",
    hashRequestMessage: "function",
    readCandidateRequestMessage: "function",
    readSuccessfulPrimaryProof: "function",
  },
}
const openCodeDurableImports = []
for (const [relativePath, expectedExports] of Object.entries(openCodeDurableModules)) {
  const imported = await import(pathToFileURL(path.join(openCodePackage, relativePath)).href)
  openCodeDurableImports.push(imported)
  for (const [name, type] of Object.entries(expectedExports)) {
    assert.equal(typeof imported[name], type, relativePath + " must export " + name)
  }
}
assertOpenCodePackageRootSurface(opencode, openCodeDurableImports)
const candidateRootExports = Object.values(openCodeDurableModules)
  .flatMap((expectedExports) => Object.keys(expectedExports))
  .filter((name) => name in opencode)
assert.deepEqual(candidateRootExports, [], "candidate internals must not become package-root exports")

function runCli(packageName, relativeCli, cwd) {
  fs.mkdirSync(cwd, { recursive: true })
  const result = spawnSync(process.execPath, [path.join(installed(packageName), relativeCli)], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), CODEX_HOME: undefined, OMAGENTS_SEARCH_PROVIDER: "auto", EXA_API_KEY: "", KEENABLE_API_KEY: "", YDC_API_KEY: "" },
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result
}
const openCodeSurface = path.join(home, "opencode-project")
runCli("@omagents/omagents", "bin/install.js", openCodeSurface)
const openCodeConfig = JSON.parse(fs.readFileSync(path.join(openCodeSurface, "opencode.json"), "utf8"))
assert.deepEqual(openCodeConfig.plugin, ["@omagents/omagents"])
assert.equal(openCodeConfig.websearch, false, "packed installer must default built-in websearch off")

const codexSurface = path.join(home, "codex-project")
fs.mkdirSync(path.join(home, ".codex"), { recursive: true })
runCli("@omagents/omagents-codex", "bin/install.js", codexSurface)
const pluginRoot = path.join(home, ".codex", "plugins", "cache", "omagents", "omagents", "local")
assert.equal(fs.existsSync(path.join(pluginRoot, ".codex-plugin", "plugin.json")), true)
const codexSkillsRoot = path.join(pluginRoot, "skills")
const codexOmAgentsIds = fs.readdirSync(codexSkillsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "_shared" && entry.name !== "superpowers")
  .map((entry) => entry.name)
const codexSuperpowersIds = fs.readdirSync(path.join(codexSkillsRoot, "superpowers"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
assert.deepEqual([...codexOmAgentsIds, ...codexSuperpowersIds].sort(), [...effectiveCatalogs.get("codex").keys()].sort(), "Codex must copy exactly 31 skill directories")
for (const [id, expected] of effectiveCatalogs.get("codex")) {
  const skillDirectory = path.join(codexSkillsRoot, ...(expected.source === "superpowers" ? ["superpowers", id] : [id]))
  const content = fs.readFileSync(path.join(skillDirectory, "SKILL.md"), "utf8")
  assert.equal(content, expected.content, "Codex/" + id + " must deliver the exact effective rendered document")
  assertEffectiveDocument(content, expected, "Codex/" + id)
}
const codexBrainstormingRoot = path.join(codexSkillsRoot, "superpowers", "brainstorming")
assertBrainstormingResources(codexBrainstormingRoot, "Codex copy")
assert.equal(fs.existsSync(path.join(pluginRoot, "skills", "_shared", "scripts", "loop_engine.py")), true)
assert.match(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"), /\[plugins\."omagents@omagents"\]/)
assert.match(
  fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"),
  /\[skills\]\n# omagents: 31 bundled skills exceed the 2% default catalog budget\nmax_context_tokens = 10000/,
  "packed Codex installer must raise the skills catalog budget when unset"
)
const codexProxyDir = path.join(pluginRoot, "mcp-servers", "search-proxy")
const codexProxyEntry = path.join(codexProxyDir, "index.mjs")
assertCompleteSearchProxy(codexProxyDir, corePaths.searchProxyDir)
const codexMcp = JSON.parse(fs.readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8"))
assert.deepEqual(codexMcp.mcpServers.websearch, { command: "node", args: [codexProxyEntry] })
assert.equal(codexMcp.mcpServers.keenable, undefined)
assertSearchProxyHandshake(codexProxyEntry)

// The LSP MCP runtime must be complete inside the plugin cache: entry, shared
// modules, schemas, and the production dependency closure. It never resolves
// the source checkout, the npx cache, or a workspace node_modules.
const lspDir = path.join(pluginRoot, "mcp-servers", "lsp")
const lspEntry = path.join(lspDir, "index.mjs")
const lspModules = ["src/authorization.js", "src/env.js", "src/lsp/config.js", "src/lsp/documents.js", "src/lsp/edits.js", "src/lsp/engine.js", "src/lsp/mutation-adapter.js", "src/lsp/paths.js", "src/lsp/protocol.js", "src/lsp/results.js", "src/lsp/transactions.js"]
const lspSchemas = ["lsp-config-v1.json", "lsp-request-v1.json", "lsp-result-v1.json", "lsp-transaction-v1.json"]
assert.deepEqual(codexMcp.mcpServers.lsp, { command: "node", args: [lspEntry] })
assert.equal(JSON.stringify(codexMcp.mcpServers.lsp).includes(hostProject), false)
for (const relativePath of lspModules) {
  assert.equal(fs.existsSync(path.join(pluginRoot, ...relativePath.split("/"))), true, relativePath)
}
for (const name of lspSchemas) {
  assert.equal(fs.existsSync(path.join(pluginRoot, "schemas", name)), true, name)
}
assert.equal(fs.existsSync(path.join(pluginRoot, "node_modules", "vscode-jsonrpc", "package.json")), true, "the LSP dependency closure must be copied")

function probeLspEntry(options) {
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH, NODE_PATH: "", NODE_OPTIONS: "", ...options.env }
    const child = spawn(process.execPath, [lspEntry], { cwd: options.cwd, env, stdio: ["pipe", "pipe", "pipe"] })
    const messages = []
    let buffered = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      reject(new Error("the packed LSP MCP probe timed out; stderr: " + stderr))
    }, 60_000)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      buffered += chunk
      let newline
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        if (line.trim() === "") continue
        const message = JSON.parse(line)
        messages.push(message)
        if (message.id === 3) child.stdin.end()
      }
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on("exit", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: code, signal, stderr, messages })
    })
    child.stdin.write([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "packed-lsp-probe", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lsp", arguments: { action: "status" } } },
    ].map((message) => JSON.stringify(message)).join("\n") + "\n")
  })
}

const lspWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-packed-lsp-"))
const lspHome = path.join(lspWorkspace, "home")
fs.mkdirSync(path.join(lspHome, ".omagents"), { recursive: true })
fs.writeFileSync(path.join(lspHome, ".omagents", "lsp.json"), JSON.stringify({
  schemaVersion: 1,
  servers: {
    probe: {
      command: process.execPath,
      args: ["-e", ""],
      documentSelector: [{ language: "typescript", scheme: "file", pattern: "**/*.ts" }],
    },
  },
}, null, 2))
const unprovenLsp = await probeLspEntry({ cwd: lspWorkspace, env: {} })
assert.equal(unprovenLsp.status, 0, unprovenLsp.stderr)
assert.equal(unprovenLsp.stderr, "")
assert.equal(unprovenLsp.messages.length, 3)
assert.equal(unprovenLsp.messages[0].result.serverInfo.name, "omagents-lsp")
assert.deepEqual(unprovenLsp.messages[1].result.tools, [], "an unproven binding exposes no tool")
assert.equal(JSON.parse(unprovenLsp.messages[2].result.content[0].text).error.code, "unsupported")

const unattestedLsp = await probeLspEntry({
  cwd: lspWorkspace,
  env: {
    OMAGENTS_LSP_HOST: "codex",
    OMAGENTS_LSP_SESSION_ID: "packed-session",
    OMAGENTS_LSP_SESSION_ROLE: "primary",
    OMAGENTS_LSP_WORKSPACE_ROOT: lspWorkspace,
    OMAGENTS_LSP_HOME: lspHome,
  },
})
assert.equal(unattestedLsp.status, 0, unattestedLsp.stderr)
assert.deepEqual(
  unattestedLsp.messages[1].result.tools,
  [],
  "valid session/root strings without the connection attestation expose no tool"
)
assert.equal(
  JSON.parse(unattestedLsp.messages[2].result.content[0].text).error.details.reason,
  "connection-isolation-unproven"
)

const boundLsp = await probeLspEntry({
  cwd: lspWorkspace,
  env: {
    OMAGENTS_LSP_HOST: "codex",
    OMAGENTS_LSP_ATTEST: "one-connection-one-session/v1",
    OMAGENTS_LSP_SESSION_ID: "packed-session",
    OMAGENTS_LSP_SESSION_ROLE: "primary",
    OMAGENTS_LSP_WORKSPACE_ROOT: lspWorkspace,
    OMAGENTS_LSP_HOME: lspHome,
  },
})
assert.equal(boundLsp.status, 0, boundLsp.stderr)
assert.equal(boundLsp.stderr, "")
assert.equal(
  fs.realpathSync(lspEntry).startsWith(fs.realpathSync(hostProject) + path.sep),
  false,
  "the runtime entry lives outside the host project"
)
assert.deepEqual(boundLsp.messages[1].result.tools.map((tool) => tool.name), ["lsp"])
const lspStatus = JSON.parse(boundLsp.messages[2].result.content[0].text)
assert.equal(lspStatus.ok, true, JSON.stringify(lspStatus.error ?? lspStatus))
assert.equal(lspStatus.serverResults[0].server, "probe")
assert.equal(lspStatus.serverResults[0].state, "not-started", "status must not spawn a language server")
fs.rmSync(lspWorkspace, { recursive: true, force: true })

for (const name of ["@omagents/core", "@omagents/omagents", "@omagents/omagents-codex"]) {
  const resolved = fs.realpathSync(installed(name))
  assert.ok(resolved.startsWith(fs.realpathSync(hostProject) + path.sep))
}
console.log(JSON.stringify({
  coreAssets: true,
  bundledSuperpowers: 15,
  omagentsSkills: 16,
  openCodeV1: true,
  openCodeV2: true,
  coreDurableModules: Object.keys(coreDurableModules).length,
  openCodeDurableModules: Object.keys(openCodeDurableModules).length,
  openCodeCandidateRootExports: candidateRootExports.length,
  openCodeCli: true,
  codexCli: true,
  coreSearchProxy: true,
  codexSearchProxy: true,
  codexLspRuntime: true,
  searchProxyModules: searchProxyModules.length,
  windowsPython: true,
  dshBackgroundArgument: false,
}))
`

const DSH_PROBE = String.raw`
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"
import * as core from "@omagents/core"

const profileDirectory = process.cwd()
const dshHome = path.resolve(profileDirectory, "..", "..")
const smokeProfile = path.join(dshHome, "profiles", "loader-smoke")
fs.mkdirSync(smokeProfile, { recursive: true })
if (!fs.existsSync(path.join(smokeProfile, "node_modules"))) {
  fs.symlinkSync(path.join(profileDirectory, "node_modules"), path.join(smokeProfile, "node_modules"), process.platform === "win32" ? "junction" : "dir")
}
process.env.DSH_HOME = dshHome
process.env.HOME = path.join(dshHome, "user-home")
process.env.USERPROFILE = process.env.HOME
fs.mkdirSync(process.env.HOME, { recursive: true })
delete process.env.DEEPSEEK_API_KEY

const dshExpected = new Map(
  core.listSkillDefinitions({ host: "dsh" })
    .map((definition) => core.renderSkillForHost(definition, "dsh"))
    .map((skill) => [skill.id, skill])
)
assert.equal(dshExpected.size, 31)
const brainstormingSource = path.join(core.getCorePaths().superpowersDir, "skills", "brainstorming")
function assertDshBrainstormingResources(deliveredRoot) {
  assert.equal(fs.existsSync(deliveredRoot), true, "DSH brainstorming resourceBase must exist")
  assert.equal(fs.lstatSync(deliveredRoot).isDirectory(), true)
  for (const relative of ["builder-check-prompt.md", "visual-companion.md", "scripts/helper.js"]) {
    const delivered = path.join(deliveredRoot, ...relative.split("/"))
    assert.equal(fs.existsSync(delivered), true, "DSH resourceBase is missing " + relative)
    assert.equal(fs.lstatSync(delivered).isFile(), true)
    assert.deepEqual(fs.readFileSync(delivered), fs.readFileSync(path.join(brainstormingSource, ...relative.split("/"))), "DSH resourceBase/" + relative + " must preserve upstream bytes")
  }
}

let root
let entry
let server
try {
const { Context } = await import("@deepseek-ai/cordis")
const { default: Loader } = await import("@deepseek-ai/cordis-plugin-loader")
root = new Context()
const skillProviders = []
const tools = new Map()
const commands = new Map()
root.provide("omagentsPython", { ensureBaseEnvironment: async () => ({ status: "isolated" }) })
root.provide("mcpManager", { has: () => true, register: () => { throw new Error("unexpected MCP override") } })
root.provide("skills", {
  registerProvider(create) {
    skillProviders.push(create({ signal: new AbortController().signal, invalidate() {} }))
    return () => {}
  },
})
root.provide("tools", { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } })
root.provide("commands", { register(command) { commands.set(command.name, command); return () => commands.delete(command.name) } })
root.provide("subagents", { interrupt() {} })
await root.plugin(Loader, { baseUrl: pathToFileURL(smokeProfile + path.sep).href })
const id = await root.loader.create({ name: "@omagents/omagents-dsh" })
await root.loader.await()
entry = root.loader.resolve(id)
assert.equal(entry.disabled, false)
assert.ok(entry.fiber)
await entry.fiber.await()
const runtime = entry.fiber.ctx.omagents ?? root.get("omagents")
assert.ok(runtime)
assert.equal(runtime.health.host.status, "ready")
assert.equal(
  runtime.health.persistence.status,
  "ready",
  JSON.stringify(runtime.health.persistence)
)
await new Promise((resolve) => setImmediate(resolve))
assert.deepEqual(skillProviders.map((provider) => provider.name).sort(), ["omagents", "superpowers"])
const listedSkills = []
for (const provider of skillProviders) {
  const observation = await provider.list({})
  listedSkills.push(...(Array.isArray(observation) ? observation : observation.candidates))
}
assert.equal(listedSkills.length, 31)
assert.deepEqual(listedSkills.map((skill) => skill.name).sort(), [...dshExpected.keys()].sort(), "DSH list() must expose exactly the 31 effective IDs")
for (const candidate of listedSkills) {
  const expected = dshExpected.get(candidate.name)
  assert.ok(expected, "DSH list() returned unexpected skill " + candidate.name)
  assert.equal(candidate.description, expected.frontmatter.description, "DSH list()/" + candidate.name + " effective description")
  assert.equal(candidate.path, expected.path, "DSH list()/" + candidate.name + " selected path")
  assert.equal(candidate.resourceBase.kind, "directory")
  assert.equal(fs.realpathSync(candidate.resourceBase.path), fs.realpathSync(expected.directory), "DSH list()/" + candidate.name + " resourceBase")
  const provider = skillProviders.find((entry) => entry.name === candidate.provider)
  const loaded = await provider.get(candidate, {})
  assert.ok(loaded, "DSH get() must load " + candidate.name)
  assert.equal(loaded.name, expected.frontmatter.name, "DSH get()/" + candidate.name + " effective name")
  assert.equal(loaded.description, expected.frontmatter.description, "DSH get()/" + candidate.name + " effective description")
  assert.equal(loaded.content, expected.body, "DSH get()/" + candidate.name + " effective rendered body")
  assert.equal(loaded.path, expected.path, "DSH get()/" + candidate.name + " selected path")
  assert.equal(loaded.resourceBase.kind, "directory")
  assert.equal(fs.realpathSync(loaded.resourceBase.path), fs.realpathSync(expected.directory), "DSH get()/" + candidate.name + " resourceBase")
}
assertDshBrainstormingResources(listedSkills.find((skill) => skill.name === "brainstorming").resourceBase.path)
const nativeWorkflow = listedSkills.find((skill) => skill.name === "deep-research")
assert.ok(nativeWorkflow)
const loadedNativeWorkflow = await skillProviders.find((provider) => provider.name === nativeWorkflow.provider).get(nativeWorkflow, {})
assert.ok(loadedNativeWorkflow)
assert.match(loadedNativeWorkflow.content, /native DSH/)
assert.ok(tools.has("parallel_status"))
assert.ok(commands.has("ps"))
const job = await runtime.board.registerLaunch({ host: "dsh", hostTaskId: "packed-loader", parentSessionId: "packed-parent", childName: "packed-loader", agent: "spawn", description: "Packed Loader smoke" })
await runtime.board.flush()
const persisted = JSON.parse(fs.readFileSync(path.join(smokeProfile, "omagents", "job-board.json"), "utf8"))
assert.equal(persisted.jobs[0].id, job.id)

const clientArtifact = path.join(profileDirectory, "node_modules", "@omagents", "omagents-dsh", "dist", "client.js")
server = http.createServer((request, response) => {
  if (request.url !== "/client.js") { response.writeHead(404).end(); return }
  response.writeHead(200, { "content-type": "text/javascript" })
  fs.createReadStream(clientArtifact).pipe(response)
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
const served = await fetch("http://127.0.0.1:" + address.port + "/client.js")
assert.equal(served.status, 200)
const clientSource = await served.text()
assert.match(clientSource, /window\.__ModuleLoader__\.load\(\{/)
assert.match(clientSource, /@omagents\/omagents-dsh/)
if (process.env.OMAGENTS_DSH_PROBE_FAIL) throw new Error("intentional DSH probe failure")
await new Promise((resolve) => server.close(resolve))
root.loader.remove(id)
await entry.fiber.dispose()
await root.fiber.dispose()
console.log(JSON.stringify({ realLoader: true, skills: listedSkills.length, clientServed: true, prepareScriptsRun: 0, clientArtifact }))
} finally {
  if (server?.listening) await new Promise((resolve) => server.close(resolve))
  if (entry?.fiber) await Promise.resolve(entry.fiber.dispose()).catch(() => {})
  if (root) await Promise.resolve(root.fiber.dispose()).catch(() => {})
}
`

const PI_PROBE = String.raw`
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

import * as core from "@omagents/core"

const configDir = path.join(process.cwd(), "pi-agent")
fs.mkdirSync(configDir, { recursive: true })
process.env.PI_CODING_AGENT_DIR = configDir
process.env.OMAGENTS_PI_ROLE = ""

const piExpected = new Map(
  core.listSkillDefinitions({ host: "pi" })
    .map((definition) => core.renderSkillForHost(definition, "pi"))
    .map((skill) => [skill.id, skill])
)
assert.equal(piExpected.size, 31)
const brainstormingSource = path.join(core.getCorePaths().superpowersDir, "skills", "brainstorming")
function assertPiBrainstormingResources(deliveredRoot) {
  assert.equal(fs.existsSync(deliveredRoot), true, "Pi brainstorming cache root must exist")
  assert.equal(fs.lstatSync(deliveredRoot).isDirectory(), true)
  for (const relative of ["builder-check-prompt.md", "visual-companion.md", "scripts/helper.js"]) {
    const delivered = path.join(deliveredRoot, ...relative.split("/"))
    assert.equal(fs.existsSync(delivered), true, "Pi cache is missing " + relative)
    assert.equal(fs.lstatSync(delivered).isFile(), true)
    assert.deepEqual(fs.readFileSync(delivered), fs.readFileSync(path.join(brainstormingSource, ...relative.split("/"))), "Pi cache/" + relative + " must preserve upstream bytes")
  }
}

const { default: extension } = await import("@omagents/omagents-pi")
assert.equal(typeof extension, "function", "packed Pi package must default-export its extension")

const handlers = new Map()
const tools = {}
const commands = {}
const registered = {}
const pi = {
  on(event, handler) {
    handlers.set(event, handler)
  },
  registerMcpServer(name, config) {
    registered[name] = config
  },
  registerTool(definition) {
    tools[definition.name] = definition
  },
  registerCommand(name, definition) {
    commands[name] = definition
  },
}

extension(pi, {
  configDir,
  core,
  env: { ...process.env, OMAGENTS_SEARCH_PROVIDER: "auto", OMAGENTS_PI_ROLE: "" },
  ensureBaseEnvironment: async () => ({ status: "isolated" }),
})

assert.ok(registered.websearch, "the packed Pi extension must register the local Search Proxy")
assert.deepEqual(Object.keys(tools).sort(), [
  "cancel_task",
  "parallel_status",
  "read_artifact",
  "research_create_run",
  "research_dispatch",
  "research_seal_run",
  "research_status",
  "subagent",
  "subagent_log",
  "wait_for_jobs",
])
assert.equal(
  Object.hasOwn(tools, "lsp"),
  false,
  "a workspace with no configured language server exposes no lsp tool"
)
assert.ok(commands.ps)

const discovered = await handlers.get("resources_discover")({ reason: "startup" })
assert.equal(discovered.skillPaths.length, 1)
const skillDirectories = fs
  .readdirSync(discovered.skillPaths[0], { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
assert.equal(skillDirectories.length, 31)
assert.deepEqual(skillDirectories.map((entry) => entry.name).sort(), [...piExpected.keys()].sort(), "Pi must materialize exactly the 31 effective IDs")
for (const [id, expected] of piExpected) {
  const content = fs.readFileSync(path.join(discovered.skillPaths[0], id, "SKILL.md"), "utf8")
  assert.equal(content, expected.content, "Pi/" + id + " must deliver the exact effective rendered document")
  const delivered = core.parseSkillFrontmatter(content)
  assert.deepEqual(delivered.frontmatter, expected.frontmatter, "Pi/" + id + " effective frontmatter")
  assert.equal(delivered.frontmatter.description, expected.description, "Pi/" + id + " effective description")
}
assertPiBrainstormingResources(path.join(discovered.skillPaths[0], "brainstorming"))
assert.match(
  fs.readFileSync(path.join(discovered.skillPaths[0], "deep-research", "SKILL.md"), "utf8"),
  /Pi Deep Research/
)

const ctx = {
  cwd: process.cwd(),
  model: { provider: "packed", id: "model" },
  thinkingLevel: "off",
  sessionManager: { getSessionId: () => "packed-parent" },
  ui: { notify() {} },
}
await handlers.get("session_start")({ reason: "startup" }, ctx)
const injected = await handlers.get("context")({ messages: [] }, ctx)
assert.match(injected.messages[0].content[0].text, /omagents:pi-routing-contract/)

const status = JSON.parse(
  (await tools.parallel_status.execute("probe", {}, undefined, undefined, ctx)).content[0].text
)
assert.equal(status.total, 0)
await handlers.get("session_shutdown")({ reason: "quit" }, ctx)

// Exercise the packed human CLI and one real Git-backed joint transition in an
// isolated workspace, not only the extension's registration surface.
const { runHistoryCli } = await import("@omagents/omagents-pi/bin/history.js")
const { registerPiFileHistory } = await import("@omagents/omagents-pi/src/file-history.js")
const historyWorkspace = path.join(process.cwd(), "history-workspace")
const historyConfig = path.join(process.cwd(), "history-agent")
fs.mkdirSync(historyWorkspace, { recursive: true })
fs.mkdirSync(historyConfig, { recursive: true })
function git(...args) {
  const result = spawnSync("git", args, { cwd: historyWorkspace, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}
git("init", "-q")
git("config", "user.email", "packed@example.test")
git("config", "user.name", "Packed Probe")
fs.writeFileSync(path.join(historyWorkspace, "a.txt"), "before\n")
git("add", "a.txt")
git("commit", "-qm", "initial")
const historySessionFile = path.join(historyConfig, "session.jsonl")
const historySession = {
  file: historySessionFile,
  leaf: null,
  entries: [],
  getEntries() { return [...this.entries] },
  getBranch(fromId = this.leaf) {
    const byId = new Map(this.entries.map((entry) => [entry.id, entry]))
    const result = []
    let current = fromId ? byId.get(fromId) : undefined
    while (current) {
      result.push(current)
      current = current.parentId ? byId.get(current.parentId) : undefined
    }
    return result.reverse()
  },
  getLeafId() { return this.leaf },
  getEntry(id) { return this.entries.find((entry) => entry.id === id) },
  getSessionId() { return "packed-history" },
  getSessionFile() { return this.file },
  getSessionDir() { return historyConfig },
  getCwd() { return historyWorkspace },
  getHeader() { return { type: "session", version: 3, id: "packed-history", cwd: historyWorkspace } },
  appendMessage(role) {
    const entry = {
      type: "message",
      id: "u1",
      parentId: this.leaf,
      timestamp: new Date().toISOString(),
      message: { role, content: [{ type: "text", text: "prompt" }], timestamp: Date.now() },
    }
    this.entries.push(entry)
    this.leaf = entry.id
    this.persist()
  },
  persist() {
    fs.writeFileSync(this.file, [JSON.stringify(this.getHeader()), ...this.entries.map((entry) => JSON.stringify(entry))].join("\n") + "\n")
  },
}
historySession.persist()
const historyPi = {
  handlers: new Map(),
  on(event, handler) { this.handlers.set(event, handler) },
  appendEntry(customType, data) {
    const entry = {
      type: "custom",
      id: "ledger-" + (historySession.entries.length + 1),
      parentId: historySession.leaf,
      timestamp: new Date().toISOString(),
      customType,
      data,
    }
    historySession.entries.push(entry)
    historySession.leaf = entry.id
    historySession.persist()
  },
}
const historyController = registerPiFileHistory(historyPi, {
  configDir: historyConfig,
  env: { ...process.env },
  enabled: true,
  report() {},
})
const historyCtx = {
  cwd: historyWorkspace,
  hasUI: true,
  isIdle: () => true,
  sessionManager: historySession,
  ui: { confirm: async () => true, notify() {} },
}
await historyPi.handlers.get("session_start")({ reason: "startup" }, historyCtx)
await historyPi.handlers.get("before_agent_start")({ type: "before_agent_start" }, historyCtx)
historySession.appendMessage("user")
await historyPi.handlers.get("context")({ type: "context", messages: [] }, historyCtx)
fs.writeFileSync(path.join(historyWorkspace, "a.txt"), "after\n")
await historyPi.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, historyCtx)
await historyPi.handlers.get("session_before_tree")({
  type: "session_before_tree",
  preparation: { targetId: "u1", oldLeafId: "u1", userWantsSummary: false },
}, historyCtx)
assert.equal(fs.readFileSync(path.join(historyWorkspace, "a.txt"), "utf8"), "before\n")
historySession.leaf = null
await historyPi.handlers.get("session_tree")({ type: "session_tree", newLeafId: null, oldLeafId: "u1" }, historyCtx)
assert.equal(historyController._debug.pendingTransition, null)
await historyController.dispose({ reason: "quit" })
let historyStatus = ""
const historyCode = await runHistoryCli(["status", "--workspace", historyWorkspace, "--json"], {
  configDir: historyConfig,
  env: { ...process.env },
  stdout: (text) => { historyStatus += text },
})
assert.equal(historyCode, 0)
const historyEvidence = JSON.parse(historyStatus)
assert.equal(historyEvidence.workspace, fs.realpathSync(historyWorkspace))

console.log(
  JSON.stringify({
    piExtension: true,
    skills: skillDirectories.length,
    mcpServers: Object.keys(registered).length,
    board: true,
    contract: true,
    fileHistory: true,
    historyCli: true,
  })
)
`

async function runProbe(name, source, cwd) {
  const probePath = path.join(cwd, `${name}.mjs`)
  fs.writeFileSync(probePath, source)
  const result = await run(process.execPath, [probePath], {
    cwd,
    timeoutMs: Number(process.env.OMAGENTS_PACKED_PROBE_TIMEOUT_MS ?? 120_000),
    env: {
      ...process.env,
      HOME: path.join(path.dirname(cwd), "home"),
      USERPROFILE: path.join(path.dirname(cwd), "home"),
      NODE_PATH: "",
      NODE_OPTIONS: "",
      GITHUB_TOKEN: "",
      OMAGENTS_SEARCH_PROVIDER: "auto",
      EXA_API_KEY: "",
      KEENABLE_API_KEY: "",
      YDC_API_KEY: "",
      CONTEXT7_API_KEY: "",
      DEEPSEEK_API_KEY: "",
      DSH_TELEMETRY_DISABLED: "1",
    },
  })
  const lines = result.stdout.trim().split("\n")
  return JSON.parse(lines.at(-1))
}

test(
  "five aligned tarballs install and run in an offline clean room",
  { timeout: Number(process.env.OMAGENTS_PACKED_TEST_TIMEOUT_MS ?? 1_800_000) },
  async (t) => {
    const previousTestTmp = process.env.OMAGENTS_TEST_TMP
    fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const aliasContainer = fs.mkdtempSync(path.join(ARTIFACT_ROOT, "realpath-alias-"))
    const testTmpAlias = path.join(aliasContainer, "tmp")
    fs.symlinkSync(
      fs.realpathSync(os.tmpdir()),
      testTmpAlias,
      process.platform === "win32" ? "junction" : "dir"
    )
    process.env.OMAGENTS_TEST_TMP = testTmpAlias
    t.after(() => {
      if (previousTestTmp === undefined) delete process.env.OMAGENTS_TEST_TMP
      else process.env.OMAGENTS_TEST_TMP = previousTestTmp
      fs.rmSync(aliasContainer, { recursive: true, force: true })
    })

    const summary = await prepareCleanRoom({ pack: true })
    assert.equal(
      summary.cleanRoot,
      fs.realpathSync(summary.cleanRoot),
      "OMAGENTS_TEST_TMP aliases must produce canonical clean-room paths"
    )
    assert.equal(summary.packed.artifacts.length, 5)
    assert.equal(new Set(summary.packed.artifacts.map((artifact) => artifact.version)).size, 1)
    assert.equal(summary.prepareScriptsRun, 0)

    await t.test("Core assets, all skills, OpenCode V1/V2, and no-arg CLIs", async () => {
      const result = await runProbe("host-clean-room-probe", HOST_PROBE, summary.hostProject)
      assert.deepEqual(result, {
        coreAssets: true,
        bundledSuperpowers: 15,
        omagentsSkills: 16,
        openCodeV1: true,
        openCodeV2: true,
        coreDurableModules: 2,
        openCodeDurableModules: 5,
        openCodeCandidateRootExports: 0,
        openCodeCli: true,
        codexCli: true,
        coreSearchProxy: true,
        codexSearchProxy: true,
        codexLspRuntime: true,
        searchProxyModules: 6,
        windowsPython: true,
        dshBackgroundArgument: false,
      })
    })

    await t.test("packed Pi registers its extension, lazy skills, tools, and Board", async () => {
      const result = await runProbe("pi-clean-room-probe", PI_PROBE, summary.hostProject)
      assert.equal(result.piExtension, true)
      assert.equal(result.skills, 31)
      assert.ok(result.mcpServers >= 4)
      assert.equal(result.board, true)
      assert.equal(result.contract, true)
    })

    await t.test("packed DSH uses the real Loader and serves its built Client", async () => {
      const result = await runProbe("dsh-clean-room-probe", DSH_PROBE, summary.profileDirectory)
      assert.equal(result.realLoader, true)
      assert.equal(result.skills, 31)
      assert.equal(result.clientServed, true)
      assert.equal(result.prepareScriptsRun, 0)
      assert.equal(result.clientArtifact, summary.clientArtifact)
      assert.equal(fs.existsSync(result.clientArtifact), true)
    })

    const evidence = {
      cleanRoom: summary.cleanRoot,
      tarballs: summary.packed.artifacts.map(({ name, version, filename, sha256 }) => ({
        name,
        version,
        filename,
        sha256,
      })),
      prepareScriptsRun: summary.prepareScriptsRun,
      offline: true,
      completedAt: new Date().toISOString(),
    }
    fs.writeFileSync(
      path.join(ARTIFACT_ROOT, "packed-verification.json"),
      `${JSON.stringify(evidence, null, 2)}\n`
    )
  }
)
