import { test } from "node:test"
import assert from "node:assert"
import fs from "fs"
import os from "os"
import path from "path"
import { SKILL_ROUTING_POLICY } from "@omagents/core"
import { importModule } from "./import-module.js"
import { spawn } from "node:child_process"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const SKILLS_DIR = path.join(ROOT, "packages", "core", "skills")
const PLUGINS_DIR = path.join(ROOT, "packages", "opencode", "src")
const SEARCH_PROXY_ENTRY = path.join(
  ROOT,
  "packages",
  "core",
  "mcp-servers",
  "search-proxy",
  "index.mjs"
)

test("plugin entry point exists", () => {
  assert.ok(fs.existsSync(path.join(PLUGINS_DIR, "index.js")))
})

test("parallel engine exists", () => {
  assert.ok(fs.existsSync(path.join(PLUGINS_DIR, "parallel.js")))
})

test("OpenCode parallel execution delegates state and persistence to Core", () => {
  const source = fs.readFileSync(path.join(PLUGINS_DIR, "parallel.js"), "utf8")
  assert.ok(!source.includes("jobBoard = new Map()"), "legacy global board must be removed")
  assert.ok(!source.includes("function persistJobBoard"), "legacy persistence must be removed")
  assert.ok(
    source.includes("createBoardServiceClient"),
    "the adapter connects to the shared Board Service"
  )
  assert.ok(!source.includes("JobBoard.open("), "the host never opens the durable Board itself")
  assert.ok(
    !source.includes("new JsonJobStore"),
    "the host never opens the durable JSON store itself"
  )
})

test("index.js exports dual V1/V2 entry point", async () => {
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  // V1: named export scanned by older V1 hosts
  assert.strictEqual(typeof mod.OmagentsPlugin, "function")
  // Dual descriptor: V1 >= 1.18.29 calls default.server(), V2 reads id + setup()
  assert.strictEqual(typeof mod.default, "object")
  assert.strictEqual(mod.default.id, "omagents")
  assert.strictEqual(typeof mod.default.server, "function")
  assert.strictEqual(typeof mod.default.setup, "function")
  assert.strictEqual(mod.default.server, mod.OmagentsPlugin)
})

test("V1 materializes native skills and injects one compact guided bootstrap", async (t) => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v1-routing-"))
  t.after(() => removeTempProfile(storage))
  const mod = await importModule(path.join(PLUGINS_DIR, "index.js"))
  const plugin = await mod.default.server({
    omagents: {
      jobStorePath: path.join(storage, "job-board.json"),
      tuiStatePath: path.join(storage, "tui-state.json"),
    },
    client: {
      session: {
        get: async ({ path: { id } }) => ({
          data: { id, ...(id === "ses_v1_child" ? { parentID: "ses_v1_parent" } : {}) },
        }),
      },
    },
  })
  t.after(() => plugin.dispose?.().catch(() => {}))
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)

  assert.equal(config.skills.paths.length, 1, "only the materialized bundled catalog is registered")
  const renderedDirectory = config.skills.paths[0]
  assert.equal(path.basename(path.dirname(path.dirname(renderedDirectory))), "rendered-skills")
  assert.match(path.basename(renderedDirectory), /^[a-f0-9]{64}$/)
  assert.equal(
    fs
      .readdirSync(renderedDirectory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).length,
    31
  )

  const output = {
    messages: [
      {
        info: { id: "message-v1-parent", role: "user", sessionID: "ses_v1_parent" },
        parts: [{ type: "text", text: "original request" }],
      },
    ],
  }
  await plugin["experimental.chat.messages.transform"]({}, output)
  const bootstrap = output.messages[0].parts.find((part) =>
    part.text?.startsWith("<OmAgents_Skill_Routing>")
  )
  assert.ok(bootstrap, "compact guided bootstrap present")
  assert.ok(bootstrap.text.includes(SKILL_ROUTING_POLICY))
  assert.match(bootstrap.text, /Tool Mapping for OpenCode/)
  assert.match(bootstrap.text, /native `skill` tool/)
  const promptText = output.messages[0].parts.map((part) => part.text || "").join("\n")
  assert.doesNotMatch(promptText, /1%|might apply|BEFORE any response|EXTREMELY/i)
  assert.equal(output.messages[0].parts.at(-1).text, "original request")

  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.equal(
    output.messages[0].parts.filter((part) => part.text?.startsWith("<OmAgents_Skill_Routing>"))
      .length,
    1,
    "repeated dispatch does not duplicate the bootstrap"
  )

  const childOutput = {
    messages: [
      {
        info: { id: "message-v1-child", role: "user", sessionID: "ses_v1_child" },
        parts: [{ type: "text", text: "child task" }],
      },
    ],
  }
  await plugin["experimental.chat.messages.transform"]({}, childOutput)
  assert.ok(
    !childOutput.messages[0].parts.some((part) => part.text?.includes(SKILL_ROUTING_POLICY))
  )
})

test("index.js consumes canonical MCP definitions from Core", async () => {
  const indexSource = fs.readFileSync(path.join(PLUGINS_DIR, "index.js"), "utf-8")
  assert.ok(indexSource.includes("resolveMcpServers"), "index.js should use the Core resolver")
  assert.ok(!indexSource.includes("base.json"), "Core should own the base catalog import")
})

test("SKILL_SCRIPT_DIRS includes _shared/scripts", () => {
  const indexSource = fs.readFileSync(path.join(PLUGINS_DIR, "index.js"), "utf-8")
  assert.ok(
    indexSource.includes('"_shared", "scripts"'),
    "SKILL_SCRIPT_DIRS should include _shared/scripts for loop_engine.py"
  )
})

test("OpenCode delegates Python provisioning to the shared environment module", () => {
  const indexSource = fs.readFileSync(path.join(PLUGINS_DIR, "index.js"), "utf-8")
  assert.ok(
    indexSource.includes("ensureBaseEnvironment"),
    "Plugin should delegate base provisioning"
  )
  assert.ok(indexSource.includes("AGENT_VENV_BIN"), "Plugin should use the shared venv bin path")
  assert.ok(
    indexSource.includes("_provisioning"),
    "Plugin should retain once-per-process deduplication"
  )
  assert.ok(
    !indexSource.includes("REQUIRED_PYTHON_PACKAGES"),
    "Package definitions should be shared"
  )
  assert.ok(
    !indexSource.includes('["-m", "venv", AGENT_VENV]'),
    "Plugin should not create venvs itself"
  )
})

test("Core owns the Superpowers dependency pinned to a commit", () => {
  const corePkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages", "core", "package.json"), "utf-8")
  )
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"))
  const opencodePkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages", "opencode", "package.json"), "utf-8")
  )
  const dep = corePkg.dependencies.superpowers
  assert.ok(dep.includes("#22f0b463e7a5e579904dd6211a520321035526f7"))
  assert.ok(corePkg.bundledDependencies.includes("superpowers"))
  assert.equal(rootPkg.dependencies?.superpowers, undefined)
  assert.equal(rootPkg.bundledDependencies, undefined)
  assert.equal(opencodePkg.dependencies?.superpowers, undefined)
  assert.equal(opencodePkg.bundledDependencies, undefined)
})

test("Core mcp-servers/base.json contains only unconditional servers", () => {
  const basePath = path.join(ROOT, "packages", "core", "mcp-servers", "base.json")
  assert.ok(fs.existsSync(basePath), "packages/core/mcp-servers/base.json should exist")
  const data = JSON.parse(fs.readFileSync(basePath, "utf-8"))
  const expected = ["agentmemory", "codegraph", "context7", "websearch"]
  assert.deepStrictEqual(
    Object.keys(data).sort(),
    expected.sort(),
    "base.json should contain exactly the four unconditional MCP servers"
  )
})

test("index.js leaves conditional github/grep_app fallback logic to Core", () => {
  const indexSource = fs.readFileSync(path.join(PLUGINS_DIR, "index.js"), "utf-8")
  assert.ok(
    !indexSource.includes("process.env.GITHUB_TOKEN"),
    "index.js should not inspect GITHUB_TOKEN"
  )
  assert.ok(
    !indexSource.includes("BUILTIN_MCPS.github"),
    "Core should conditionally resolve github"
  )
  assert.ok(
    !indexSource.includes("BUILTIN_MCPS.grep_app"),
    "Core should conditionally resolve grep_app"
  )
})

const probeChildren = []

async function getRegisteredMcps(env, configuredMcps = {}) {
  const script = `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import mod from "./packages/opencode/src/index.js";
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v1-test-"));
    const p = await mod.server({ omagents: {
      jobStorePath: path.join(storage, "job-board.json"),
      tuiStatePath: path.join(storage, "tui-state.json")
    } });
    const config = { skills: { paths: [] }, mcp: ${JSON.stringify(configuredMcps)} };
    await p.config(config);
    await p.dispose?.();
    console.log(JSON.stringify(config.mcp));
    // Windows refuses to delete a profile a live Board Service still owns, so
    // stop that service before the removal and retry while it exits.
    try {
      const { stopBoardService } = await import("@omagents/core");
      await stopBoardService({ profileRoot: storage });
    } catch {}
    try {
      fs.rmSync(storage, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
    // The probe is done once it has printed. A lingering host handle must not
    // keep this child alive: the parent waits for its exit.
    process.exit(0);
  `
  const childEnv = {
    ...process.env,
    OMAGENTS_SEARCH_PROVIDER: "auto",
    EXA_API_KEY: "",
    KEENABLE_API_KEY: "",
    YDC_API_KEY: "",
    ...env,
    SHELL: "omagents-test-shell",
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key]
  }
  // An asynchronous spawn with an explicit bound is the only form a runner
  // timeout can interrupt. The child may leave a detached Board Service holding
  // its stdout pipe, so this waits for `exit`, never for pipe EOF.
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: childEnv,
    windowsHide: true,
  })
  probeChildren.push(child)
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill("SIGKILL")
  }, 60_000)
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (exitCode) => resolve(exitCode))
  }).finally(() => clearTimeout(timer))
  if (timedOut) {
    throw new Error(
      `Child process did not complete within 60s\nstdout: ${stdout.slice(-500)}\nstderr: ${stderr.slice(-500)}`
    )
  }
  if (code !== 0) throw new Error(stderr || "Child process failed")
  const lines = stdout.trim().split("\n")
  const jsonLine = lines[lines.length - 1]
  return JSON.parse(jsonLine)
}

test("without GITHUB_TOKEN, plugin registers grep_app fallback (not github)", async () => {
  const mcps = await getRegisteredMcps({ GITHUB_TOKEN: "" })
  assert.ok(mcps.grep_app, "grep_app should be registered when GITHUB_TOKEN is absent")
  assert.ok(!mcps.github, "github should not be registered when GITHUB_TOKEN is absent")
})

test("with GITHUB_TOKEN, plugin registers github (not grep_app)", async () => {
  const mcps = await getRegisteredMcps({ GITHUB_TOKEN: "example-fake-token-for-test" })
  assert.ok(mcps.github, "github should be registered when GITHUB_TOKEN is present")
  assert.ok(!mcps.grep_app, "grep_app should not be registered when GITHUB_TOKEN is present")
})

test("context7 always registers as local @upstash/context7-mcp", async () => {
  const mcps = await getRegisteredMcps({})
  assert.strictEqual(mcps.context7.type, "local", "context7 should be local")
  assert.deepStrictEqual(mcps.context7.command, ["npx", "-y", "@upstash/context7-mcp@4.9.15"])
})

test("CONTEXT7_API_KEY is passed through to the local context7 MCP", async () => {
  const mcps = await getRegisteredMcps({ CONTEXT7_API_KEY: "example-fake-context7-key-for-test" })
  assert.strictEqual(
    mcps.context7.environment.CONTEXT7_API_KEY,
    "example-fake-context7-key-for-test"
  )
})

test("context7 registers without environment when CONTEXT7_API_KEY is unset", async () => {
  const mcps = await getRegisteredMcps({ CONTEXT7_API_KEY: "" })
  assert.strictEqual(mcps.context7.environment, undefined)
})

test("explicit Exa with EXA_API_KEY stays remote and uses x-api-key authentication", async () => {
  const mcps = await getRegisteredMcps({
    OMAGENTS_SEARCH_PROVIDER: "exa",
    EXA_API_KEY: "example-fake-exa-key-for-test",
  })
  assert.strictEqual(mcps.websearch.type, "remote", "websearch should stay remote with EXA_API_KEY")
  assert.strictEqual(mcps.websearch.url, "https://mcp.exa.ai/mcp")
  assert.strictEqual(mcps.websearch.headers["x-api-key"], "example-fake-exa-key-for-test")
  assert.strictEqual(mcps.websearch.oauth, false)
  assert.strictEqual(mcps.websearch.command, undefined)
  assert.strictEqual(mcps.websearch.environment, undefined)
})

test("explicit Exa without EXA_API_KEY uses the anonymous remote exa endpoint", async () => {
  const mcps = await getRegisteredMcps({ OMAGENTS_SEARCH_PROVIDER: "exa", EXA_API_KEY: "" })
  assert.strictEqual(mcps.websearch.type, "remote", "websearch should stay remote without a key")
  assert.strictEqual(mcps.websearch.url, "https://mcp.exa.ai/mcp")
  assert.strictEqual(mcps.websearch.headers, undefined)
  assert.strictEqual(mcps.websearch.environment, undefined)
})

test("default, empty, and auto provider selection register local websearch", async () => {
  for (const [selection, provider] of [
    ["default", undefined],
    ["empty", ""],
    ["auto", "auto"],
  ]) {
    const mcps = await getRegisteredMcps({
      OMAGENTS_SEARCH_PROVIDER: provider,
      EXA_API_KEY: "",
      KEENABLE_API_KEY: "",
    })
    assert.deepStrictEqual(
      mcps.websearch,
      {
        type: "local",
        command: ["node", SEARCH_PROXY_ENTRY],
        enabled: true,
      },
      selection
    )
  }
})

test("auto websearch passes optional search credentials to the local proxy", async () => {
  const mcps = await getRegisteredMcps({
    OMAGENTS_SEARCH_PROVIDER: "auto",
    EXA_API_KEY: "example-auto-exa-key",
    KEENABLE_API_KEY: "example-auto-keenable-key",
    YDC_API_KEY: "example-auto-youcom-key",
  })
  assert.deepStrictEqual(mcps.websearch, {
    type: "local",
    command: ["node", SEARCH_PROXY_ENTRY],
    environment: {
      EXA_API_KEY: "example-auto-exa-key",
      KEENABLE_API_KEY: "example-auto-keenable-key",
      YDC_API_KEY: "example-auto-youcom-key",
    },
    enabled: true,
  })
})

test("OpenCode V1 does not override a user-configured websearch", async () => {
  const custom = {
    type: "remote",
    url: "https://example.com/custom-websearch",
    oauth: false,
  }
  const mcps = await getRegisteredMcps({ OMAGENTS_SEARCH_PROVIDER: "auto" }, { websearch: custom })
  assert.deepStrictEqual(mcps.websearch, custom)
})

test("Keenable provider registers the keyless endpoint without Exa", async () => {
  const mcps = await getRegisteredMcps({
    OMAGENTS_SEARCH_PROVIDER: "keenable",
    EXA_API_KEY: "example-unused-exa-key",
    KEENABLE_API_KEY: "",
  })
  assert.deepStrictEqual(mcps.keenable, {
    type: "remote",
    url: "https://api.keenable.ai/mcp-public",
    oauth: false,
    enabled: true,
  })
  assert.strictEqual(mcps.websearch, undefined)
})

test("You.com provider registers the keyed direct endpoint without the proxy", async () => {
  const mcps = await getRegisteredMcps({
    OMAGENTS_SEARCH_PROVIDER: "youcom",
    EXA_API_KEY: "example-unused-exa-key",
    KEENABLE_API_KEY: "example-unused-keenable-key",
    YDC_API_KEY: "example-direct-youcom-key",
  })
  assert.deepStrictEqual(mcps.youdotcom, {
    type: "remote",
    url: "https://api.you.com/mcp",
    oauth: false,
    headers: { Authorization: "Bearer example-direct-youcom-key" },
    enabled: true,
  })
  assert.strictEqual(mcps.websearch, undefined)
  assert.strictEqual(mcps.keenable, undefined)
})

test("You.com provider registers the keyless direct endpoint without authentication", async () => {
  const mcps = await getRegisteredMcps({
    OMAGENTS_SEARCH_PROVIDER: "youcom",
    YDC_API_KEY: "",
  })
  assert.deepStrictEqual(mcps.youdotcom, {
    type: "remote",
    url: "https://api.you.com/mcp/free",
    oauth: false,
    enabled: true,
  })
  assert.strictEqual(mcps.websearch, undefined)
  assert.strictEqual(mcps.keenable, undefined)
})

test("OpenCode V1 does not override a user-configured youdotcom", async () => {
  const custom = {
    type: "remote",
    url: "https://example.com/custom-youcom",
    oauth: false,
  }
  const mcps = await getRegisteredMcps(
    { OMAGENTS_SEARCH_PROVIDER: "youcom", YDC_API_KEY: "example-unused-youcom-key" },
    { youdotcom: custom }
  )
  assert.deepStrictEqual(mcps.youdotcom, custom)
})
