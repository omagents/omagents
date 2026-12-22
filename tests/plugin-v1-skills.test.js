import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import {
  AGENT_VENV,
  getCorePaths,
  getVenvPython,
  listSkillDefinitions,
  renderSkillForHost,
  SKILL_ROUTING_POLICY,
} from "@omagents/core"
import { importModule } from "./import-module.js"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const PLUGIN_ENTRY = path.join(ROOT, "packages", "opencode", "src", "index.js")
const CORE_PATHS = getCorePaths()
const CORE_VERSION = JSON.parse(
  fs.readFileSync(path.join(CORE_PATHS.root, "package.json"), "utf8")
).version
const CAPABILITY_PREFERENCE_RULE =
  "When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason."
// Complete dae4d4f lazy override content, including Core's documentation-path note.
const BASE_LAZY_OVERRIDE_CONTENT_SHA256 =
  "073abc66dc4c001d80efb16796d2992ddf1f464dc04d0b1487e2c049dfef840d"
const BRAINSTORMING_DESCRIPTION =
  "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan."
const EXPECTED_SKILLS = [
  "agents-python-tools",
  "ast-grep",
  "brainstorming",
  "deep-research",
  "diagnosing-superpowers",
  "dispatching-parallel-agents",
  "executing-plans",
  "finishing-a-development-branch",
  "github-triage",
  "hyperplan",
  "init-deep",
  "markitdown-converter",
  "officecli",
  "playwright-web-scraping",
  "pre-publish-review",
  "privilege-escalation",
  "receiving-code-review",
  "refactor",
  "remove-ai-slops",
  "remove-deadcode",
  "requesting-code-review",
  "subagent-driven-development",
  "systematic-debugging",
  "tech-debt-audit",
  "test-driven-development",
  "using-git-worktrees",
  "using-superpowers",
  "verification-before-completion",
  "work-with-pr",
  "writing-plans",
  "writing-skills",
]
const OMAGENTS_SKILLS = new Set([
  "agents-python-tools",
  "ast-grep",
  "deep-research",
  "github-triage",
  "hyperplan",
  "init-deep",
  "markitdown-converter",
  "officecli",
  "playwright-web-scraping",
  "pre-publish-review",
  "privilege-escalation",
  "refactor",
  "remove-ai-slops",
  "remove-deadcode",
  "tech-debt-audit",
  "work-with-pr",
])

function makeStorage(t) {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v1-skills-"))
  t.after(() => removeTempProfile(storage))
  return storage
}

const openPlugins = new Set()
afterEach(async () => {
  const plugins = [...openPlugins]
  openPlugins.clear()
  for (const plugin of plugins) await plugin.dispose?.().catch(() => {})
})

async function makePlugin(storage) {
  const mod = await importModule(PLUGIN_ENTRY)
  const plugin = await mod.default.server({
    omagents: {
      jobStorePath: path.join(storage, "job-board.json"),
      tuiStatePath: path.join(storage, "tui-state.json"),
    },
  })
  openPlugins.add(plugin)
  return plugin
}

function runV1Child({ dataHome, home, cwd = ROOT, platform = null }) {
  const script = `
    const forcedPlatform = ${JSON.stringify(platform)};
    if (forcedPlatform) Object.defineProperty(process, "platform", { value: forcedPlatform });
    const { default: mod } = await import("./packages/opencode/src/index.js");
    const plugin = await mod.server({});
    const config = { skills: { paths: [] }, mcp: {} };
    await plugin.config(config);
    await plugin.dispose?.();
    console.log(JSON.stringify(config.skills.paths[0]));
  `
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_DATA_HOME: dataHome,
        OMAGENTS_SEARCH_PROVIDER: "auto",
        EXA_API_KEY: "",
        KEENABLE_API_KEY: "",
        YDC_API_KEY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.once("error", reject)
    const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000)
    child.once("close", (code, signal) => {
      clearTimeout(timeout)
      if (code === 0) {
        const lines = stdout.trim().split("\n")
        resolve(JSON.parse(lines.at(-1)))
      } else {
        reject(new Error(`V1 child exited with ${code ?? signal}:\n${stderr}\n${stdout}`))
      }
    })
  })
}

function quoteSpacedPath(value, platform = process.platform) {
  return platform === "win32"
    ? `'${value.replaceAll("'", "''")}'`
    : `'${value.replaceAll("'", "'\\''")}'`
}

function quoteSpacedCommandPath(value, platform = process.platform) {
  const quoted = quoteSpacedPath(value, platform)
  return platform === "win32" ? `& ${quoted}` : quoted
}

function renderedDirectory(storage) {
  return path.join(storage, "rendered-skills", CORE_VERSION)
}

function materializedDirectory(config, storage) {
  const directory = config.skills.paths.at(-1)
  assert.equal(path.dirname(directory), renderedDirectory(storage))
  assert.match(path.basename(directory), /^[a-f0-9]{64}$/)
  return directory
}

function catalogFiles(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, ".manifest.json"), "utf8"))
  return [
    path.join(directory, ".manifest.json"),
    ...EXPECTED_SKILLS.map((id) => path.join(directory, id, "SKILL.md")),
    ...Object.keys(manifest.resources || {}).map((relative) =>
      path.join(directory, ...relative.split("/"))
    ),
  ]
}

function directoryLink(target, alias) {
  fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir")
}

function walkCatalog(directory) {
  const files = []
  const directories = []
  const pending = [[directory, ""]]
  while (pending.length > 0) {
    const [current, relativeDirectory] = pending.pop()
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
      assert.equal(entry.isSymbolicLink(), false, `${relative} must not be a symlink`)
      if (entry.isDirectory()) {
        directories.push(relative)
        pending.push([absolute, relative])
      } else {
        assert.equal(entry.isFile(), true, `${relative} must be a regular file`)
        files.push(relative)
      }
    }
  }
  return { files: files.sort(), directories: directories.sort() }
}

function assertCompleteCatalog(directory) {
  const manifestPath = path.join(directory, ".manifest.json")
  assert.equal(fs.lstatSync(manifestPath).isFile(), true)
  assert.equal(fs.lstatSync(manifestPath).isSymbolicLink(), false)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  assert.equal(manifest.schemaVersion, 2)
  assert.equal(manifest.coreVersion, CORE_VERSION)
  assert.equal(manifest.host, "opencode-v1")
  assert.equal(manifest.contentDigest, path.basename(directory))
  assert.deepEqual(Object.keys(manifest.skills).sort(), EXPECTED_SKILLS)

  const expectedFiles = [
    ".manifest.json",
    ...EXPECTED_SKILLS.map((id) => `${id}/SKILL.md`),
    ...Object.keys(manifest.resources),
  ].sort()
  const actual = walkCatalog(directory)
  assert.deepEqual(actual.files, expectedFiles, "the exact known output files are registered")
  const expectedDirectories = new Set(EXPECTED_SKILLS)
  for (const relative of expectedFiles) {
    const parts = relative.split("/")
    for (let index = 1; index < parts.length; index += 1) {
      expectedDirectories.add(parts.slice(0, index).join("/"))
    }
  }
  assert.deepEqual(
    actual.directories,
    [...expectedDirectories].sort(),
    "no unexpected or empty nested directories survive"
  )

  for (const id of EXPECTED_SKILLS) {
    const skillPath = path.join(directory, id, "SKILL.md")
    const content = fs.readFileSync(skillPath, "utf8")
    const digest = crypto.createHash("sha256").update(content, "utf8").digest("hex")
    assert.deepEqual(manifest.skills[id], {
      source: OMAGENTS_SKILLS.has(id) ? "omagents" : "superpowers",
      digest,
    })
  }
  for (const [relative, expectedDigest] of Object.entries(manifest.resources)) {
    const content = fs.readFileSync(path.join(directory, ...relative.split("/")))
    assert.equal(
      crypto.createHash("sha256").update(content).digest("hex"),
      expectedDigest,
      relative
    )
  }
  return manifest
}

test("V1 materializes all 31 rendered skills without unresolved packaged resources", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)

  const directory = materializedDirectory(config, storage)
  assert.deepEqual(config.skills.paths, [directory])
  const ids = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  assert.deepEqual(ids, EXPECTED_SKILLS)

  const manifest = assertCompleteCatalog(directory)

  const linkedResources = [
    "requesting-code-review/code-reviewer.md",
    "test-driven-development/writing-good-tests.md",
    "subagent-driven-development/references/resuming.md",
    "subagent-driven-development/implementer-prompt.md",
    "brainstorming/visual-companion.md",
    "brainstorming/scripts/helper.js",
    "deep-research/references/workflow.md",
    "deep-research/templates/technical.md.tmpl",
  ]
  for (const relative of linkedResources) {
    assert.match(manifest.resources[relative], /^[a-f0-9]{64}$/, relative)
    const [id, ...resourceParts] = relative.split("/")
    const sourceDirectory = path.dirname(
      renderSkillForHost(
        listSkillDefinitions({ host: "opencode-v1" }).find((definition) => definition.id === id),
        "opencode-v1"
      ).path
    )
    assert.deepEqual(
      fs.readFileSync(path.join(directory, ...relative.split("/"))),
      fs.readFileSync(path.join(sourceDirectory, ...resourceParts)),
      `${relative} preserves the packaged resource bytes`
    )
  }
  assert.equal(
    Object.keys(manifest.resources).some((relative) => relative.includes("__pycache__")),
    false
  )

  const definitions = listSkillDefinitions({ host: "opencode-v1" })
  assert.equal(definitions.length, 31)
  const brainstorming = definitions.find(
    (definition) => definition.source === "superpowers" && definition.id === "brainstorming"
  )
  assert.ok(brainstorming)
  assert.equal(brainstorming.description, BRAINSTORMING_DESCRIPTION)
  assert.equal(
    brainstorming.directory,
    path.join(CORE_PATHS.superpowersDir, "skills", "brainstorming"),
    "V1 must collect resources from the upstream Superpowers directory"
  )
  const materializedBrainstorming = fs.readFileSync(
    path.join(directory, "brainstorming", "SKILL.md"),
    "utf8"
  )
  assert.ok(
    materializedBrainstorming.includes(`description: ${JSON.stringify(BRAINSTORMING_DESCRIPTION)}`),
    "V1 materializes the effective frontmatter description"
  )
  for (const definition of definitions) {
    const content = fs.readFileSync(path.join(directory, definition.id, "SKILL.md"), "utf8")
    assert.match(content, /^---\nname:/, `${definition.id} retains its complete frontmatter`)
    assert.doesNotMatch(content, /<(?:omagents-core|base-venv|python|skill-dir)>/, definition.id)
    assert.doesNotMatch(
      content,
      /(?<![\w/.-])packages\/core\/skills\//,
      `${definition.id} retains a source-checkout-relative Core path`
    )
    assert.doesNotMatch(
      content,
      /(?<![\w/\\.-])(?:deep_research|pre_research|loop_engine)\.py(?=\s)/,
      `${definition.id} retains a bare packaged Python command`
    )

    const rendered = renderSkillForHost(definition, "opencode-v1")
    const sourceDirectory = path.dirname(rendered.path)
    const relativeScript = /(?<![\w/\\.-])((?:\.\.\/[a-z0-9-]+\/scripts\/|scripts\/)[a-z0-9_.-]+)/g
    for (const match of content.matchAll(relativeScript)) {
      assert.equal(
        fs.existsSync(path.resolve(sourceDirectory, match[1])),
        false,
        `${definition.id} leaves real packaged script ${match[1]} cwd-relative`
      )
    }
  }

  const initDeep = fs.readFileSync(path.join(directory, "init-deep", "SKILL.md"), "utf8")
  assert.ok(
    initDeep.includes(
      `node ${path.join(CORE_PATHS.skillsDir, "init-deep", "scripts", "init-deep.js")}`
    ),
    "init-deep uses its absolute packaged helper"
  )
  const pythonTools = fs.readFileSync(
    path.join(directory, "agents-python-tools", "SKILL.md"),
    "utf8"
  )
  assert.ok(pythonTools.includes(path.join(CORE_PATHS.hooksDir, "base-venv.js")))
  assert.ok(pythonTools.includes(getVenvPython(AGENT_VENV)))

  const executingPlans = fs.readFileSync(
    path.join(directory, "executing-plans", "SKILL.md"),
    "utf8"
  )
  assert.ok(
    executingPlans.includes(
      path.join(CORE_PATHS.superpowersDir, "skills", "executing-plans", "scripts", "task-start")
    ),
    "Superpowers helper commands use absolute packaged paths"
  )
})

test("V1 materializes the guided override and preserves user paths and unrelated files", async (t) => {
  const storage = makeStorage(t)
  const userSkills = path.join(storage, "user-skills")
  fs.mkdirSync(userSkills, { recursive: true })
  const unrelated = path.join(storage, "keep.txt")
  fs.writeFileSync(unrelated, "keep me")
  const versionRoot = renderedDirectory(storage)
  fs.mkdirSync(versionRoot, { recursive: true })
  const cacheNote = path.join(versionRoot, "user-note.txt")
  fs.writeFileSync(cacheNote, "keep me too")
  const rawBundledPaths = [
    CORE_PATHS.skillsDir,
    path.join(CORE_PATHS.root, "skill-overrides"),
    path.join(CORE_PATHS.superpowersDir, "skills"),
  ]
  const staleGeneration = path.join(versionRoot, "stale-generation")
  fs.mkdirSync(staleGeneration)
  const aliases = path.join(storage, "aliases")
  fs.mkdirSync(aliases)
  const bundledAliases = rawBundledPaths.map((target, index) => {
    const alias = path.join(aliases, `bundled-${index}`)
    directoryLink(target, alias)
    return alias
  })
  const staleAlias = path.join(aliases, "stale-generation")
  directoryLink(staleGeneration, staleAlias)
  const unrelatedAlias = path.join(aliases, "user-skills")
  directoryLink(userSkills, unrelatedAlias)

  const plugin = await makePlugin(storage)
  const config = {
    skills: {
      paths: [
        userSkills,
        unrelatedAlias,
        ...rawBundledPaths,
        ...bundledAliases,
        staleGeneration,
        staleAlias,
      ],
    },
    mcp: {},
  }
  await plugin.config(config)

  const directory = materializedDirectory(config, storage)
  assert.deepEqual(config.skills.paths, [userSkills, unrelatedAlias, directory])
  for (const rawPath of rawBundledPaths) {
    assert.equal(
      config.skills.paths.includes(rawPath),
      false,
      `raw bundled path remains: ${rawPath}`
    )
  }
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep me")

  assert.equal(fs.readFileSync(cacheNote, "utf8"), "keep me too")

  const guided = fs.readFileSync(path.join(directory, "using-superpowers", "SKILL.md"), "utf8")
  assert.equal(
    crypto.createHash("sha256").update(guided, "utf8").digest("hex"),
    BASE_LAZY_OVERRIDE_CONTENT_SHA256,
    "the complete lazy override matches the fixed BASE content"
  )
  assert.ok(
    !guided.includes(CAPABILITY_PREFERENCE_RULE),
    "the separately preserved lazy override remains unchanged"
  )
  assert.doesNotMatch(guided, /1%|might apply|## Red Flags|## Platform Adaptation/i)
})

test("V1 parent bootstrap carries the capability rule exactly once on replay", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)
  const output = {
    messages: [
      {
        info: { id: "message-v1-parent", role: "user", sessionID: "ses_v1_parent" },
        parts: [{ type: "text", text: "original request" }],
      },
    ],
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await plugin["experimental.chat.messages.transform"]({}, output)
    const parts = output.messages[0].parts
    assert.equal(
      parts.filter((part) => part.text?.startsWith("<OmAgents_Skill_Routing>")).length,
      1,
      "the stable V1 bootstrap marker is injected exactly once"
    )
    const promptText = parts.map((part) => part.text || "").join("\n")
    assert.ok(promptText.includes(SKILL_ROUTING_POLICY))
    assert.equal(promptText.split(CAPABILITY_PREFERENCE_RULE).length - 1, 1)
    assert.equal(parts.at(-1).text, "original request")
    assert.equal(output.messages.length, 1, "no per-turn message is added")
  }
})

test("V1 cache reuse is idempotent and a digest mismatch repairs a corrupted skill", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)

  const directory = materializedDirectory(config, storage)
  const files = catalogFiles(directory)
  const oldDate = new Date("2000-01-01T00:00:00.000Z")
  for (const file of files) fs.utimesSync(file, oldDate, oldDate)

  await plugin.config(config)
  for (const file of files) {
    assert.equal(fs.statSync(file).mtimeMs, oldDate.getTime(), `${file} was needlessly rewritten`)
  }

  const target = path.join(directory, "init-deep", "SKILL.md")
  fs.writeFileSync(target, "corrupted derived skill")
  await plugin.config(config)
  const repaired = fs.readFileSync(target, "utf8")
  assert.match(repaired, /^---\nname: init-deep/)
  assert.ok(
    repaired.includes(path.join(CORE_PATHS.skillsDir, "init-deep", "scripts", "init-deep.js"))
  )

  const resourceTarget = path.join(directory, "requesting-code-review", "code-reviewer.md")
  const resourceSource = path.join(
    CORE_PATHS.superpowersDir,
    "skills",
    "requesting-code-review",
    "code-reviewer.md"
  )
  fs.writeFileSync(resourceTarget, "corrupted linked resource")
  await plugin.config(config)
  assert.deepEqual(fs.readFileSync(resourceTarget), fs.readFileSync(resourceSource))
})

test("V1 repairs missing, wrong, and extra manifest skill entries", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)

  const directory = materializedDirectory(config, storage)
  const manifestPath = path.join(directory, ".manifest.json")
  const initial = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  const expectedSkills = structuredClone(initial.skills)
  const corruptions = [
    (manifest) => {
      delete manifest.skills["init-deep"]
    },
    (manifest) => {
      manifest.skills["init-deep"] = { source: "omagents", digest: "0".repeat(64) }
    },
    (manifest) => {
      manifest.skills["init-deep"] = {
        source: "superpowers",
        digest: initial.skills["init-deep"].digest ?? initial.skills["init-deep"],
      }
    },
    (manifest) => {
      manifest.skills["stale-skill"] = { source: "omagents", digest: "f".repeat(64) }
    },
  ]

  for (const corrupt of corruptions) {
    const malformed = JSON.parse(JSON.stringify(initial))
    corrupt(malformed)
    fs.writeFileSync(manifestPath, `${JSON.stringify(malformed, null, 2)}\n`)
    await plugin.config(config)

    const repaired = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    assert.deepEqual(repaired.skills, expectedSkills)
    assert.equal(repaired.contentDigest, initial.contentDigest)
    assertCompleteCatalog(directory)

    const target = path.join(directory, "init-deep", "SKILL.md")
    const oldDate = new Date("2000-01-01T00:00:00.000Z")
    fs.utimesSync(target, oldDate, oldDate)
    await plugin.config(config)
    assert.equal(fs.statSync(target).mtimeMs, oldDate.getTime())
  }
})

test("V1 rebuilds a fresh exact tree when unexpected files and directories appear", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)
  const directory = materializedDirectory(config, storage)

  const extraSkill = path.join(directory, "stale-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(extraSkill), { recursive: true })
  fs.writeFileSync(extraSkill, "---\nname: stale-skill\n---\n")
  const nestedSkill = path.join(directory, "init-deep", "nested", "SKILL.md")
  fs.mkdirSync(path.dirname(nestedSkill), { recursive: true })
  fs.writeFileSync(nestedSkill, "---\nname: nested\n---\n")
  fs.writeFileSync(path.join(directory, "init-deep", "extra.txt"), "extra")
  fs.writeFileSync(path.join(directory, "extra.root"), "extra")
  fs.mkdirSync(path.join(directory, "empty-extra"))

  await plugin.config(config)

  assert.deepEqual(config.skills.paths, [directory])
  assertCompleteCatalog(directory)
  for (const extra of [
    extraSkill,
    nestedSkill,
    path.join(directory, "init-deep", "extra.txt"),
    path.join(directory, "extra.root"),
    path.join(directory, "empty-extra"),
  ]) {
    assert.equal(fs.existsSync(extra), false, `${extra} did not survive cache validation`)
  }
})

test("V1 concurrent same-version installs publish distinct content-addressed generations", async (t) => {
  const dataHome = makeStorage(t)
  const homeA = path.join(dataHome, "home A")
  const homeB = path.join(dataHome, "home B")
  fs.mkdirSync(homeA, { recursive: true })
  fs.mkdirSync(homeB, { recursive: true })

  const [directoryA, directoryB] = await Promise.all([
    runV1Child({ dataHome, home: homeA }),
    runV1Child({ dataHome, home: homeB }),
  ])
  assert.notEqual(directoryA, directoryB)

  const versionRoot = path.join(
    dataHome,
    "opencode",
    "storage",
    "omagents",
    "rendered-skills",
    CORE_VERSION
  )
  for (const directory of [directoryA, directoryB]) {
    assert.equal(path.dirname(directory), versionRoot)
    assert.match(path.basename(directory), /^[a-f0-9]{64}$/)
    assertCompleteCatalog(directory)
  }

  const pythonA = fs.readFileSync(path.join(directoryA, "deep-research", "SKILL.md"), "utf8")
  const pythonB = fs.readFileSync(path.join(directoryB, "deep-research", "SKILL.md"), "utf8")
  assert.notEqual(pythonA, pythonB, "test homes must produce different rendered Python paths")
  for (const [home, content] of [
    [homeA, pythonA],
    [homeB, pythonB],
  ]) {
    const interpreter = getVenvPython(path.join(home, ".venvs", "omagents"))
    assert.ok(
      content.includes(`'${interpreter}'`),
      "space-containing Python commands must be shell-quoted"
    )
  }
})

test("V1 quotes complete pre-quoted Core and Python paths with spaces and apostrophes", async (t) => {
  const temporary = makeStorage(t)
  const copiedRoot = path.join(temporary, "omagents spaced ' root")
  const home = path.join(copiedRoot, "home ' user")
  const dataHome = path.join(copiedRoot, "data home")
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(copiedRoot, "packages", "opencode"), { recursive: true })
  fs.mkdirSync(path.join(copiedRoot, "node_modules"), { recursive: true })

  const copyTree = (source, target, skipNodeModules = true) => {
    fs.cpSync(source, target, {
      recursive: true,
      filter(sourcePath) {
        const segments = sourcePath.split(path.sep)
        if (!skipNodeModules && segments.includes("node_modules")) return true
        return !segments.some((segment) =>
          ["node_modules", "__pycache__", ".git"].includes(segment)
        )
      },
    })
  }
  copyTree(path.join(ROOT, "packages", "core"), path.join(copiedRoot, "packages", "core"))
  copyTree(
    path.join(ROOT, "packages", "opencode", "src"),
    path.join(copiedRoot, "packages", "opencode", "src")
  )
  fs.copyFileSync(
    path.join(ROOT, "packages", "opencode", "package.json"),
    path.join(copiedRoot, "packages", "opencode", "package.json")
  )
  copyTree(CORE_PATHS.superpowersDir, path.join(copiedRoot, "node_modules", "superpowers"), false)

  const directory = await runV1Child({ dataHome, home, cwd: copiedRoot })
  // Node resolves the copied ESM entry to its physical path (notably /var ->
  // /private/var on macOS), so compare the rendered command with that path.
  const coreRoot = fs.realpathSync(path.join(copiedRoot, "packages", "core"))
  const runner = path.join(coreRoot, "skills", "_shared", "scripts", "code_maintenance_runner.js")
  const refactor = fs.readFileSync(path.join(directory, "refactor", "SKILL.md"), "utf8")
  assert.ok(
    refactor.includes(
      `node ${quoteSpacedPath(runner)} validate .omagents/code-maintenance/findings.json`
    ),
    "a pre-quoted Core placeholder becomes one complete shell-quoted command path"
  )

  const interpreter = getVenvPython(path.join(home, ".venvs", "omagents"))
  const converter = path.join(
    coreRoot,
    "skills",
    "markitdown-converter",
    "scripts",
    "convert_to_markdown.py"
  )
  const markitdown = fs.readFileSync(
    path.join(directory, "markitdown-converter", "SKILL.md"),
    "utf8"
  )
  assert.ok(
    markitdown.includes(`${quoteSpacedPath(interpreter)} ${quoteSpacedPath(converter)} input.pdf`),
    "Python and script paths retain exact quoting without nested old quotes"
  )

  const windowsDirectory = await runV1Child({
    dataHome: path.join(copiedRoot, "windows data home"),
    home,
    cwd: copiedRoot,
    platform: "win32",
  })
  const windowsInterpreter = getVenvPython(path.join(home, ".venvs", "omagents"), "win32")
  const windowsMarkitdown = fs.readFileSync(
    path.join(windowsDirectory, "markitdown-converter", "SKILL.md"),
    "utf8"
  )
  assert.ok(
    windowsMarkitdown.includes(
      `${quoteSpacedCommandPath(windowsInterpreter, "win32")} ${quoteSpacedPath(converter, "win32")} input.pdf`
    ),
    "PowerShell invokes a quoted Python path with the call operator"
  )
  const deepResearch = path.join(coreRoot, "skills", "deep-research", "scripts", "deep_research.py")
  const windowsResearch = fs.readFileSync(
    path.join(windowsDirectory, "deep-research", "SKILL.md"),
    "utf8"
  )
  assert.ok(
    windowsResearch.includes(
      `${quoteSpacedCommandPath(windowsInterpreter, "win32")} ${quoteSpacedPath(deepResearch, "win32")} run-all`
    ),
    "PowerShell invokes quoted bare Python CLI replacements with the call operator"
  )
})

test("V1 rejects managed symlinks without modifying their external targets", async (t) => {
  const storage = makeStorage(t)
  const external = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)
  const directory = materializedDirectory(config, storage)

  const externalSkill = path.join(external, "outside-skill")
  fs.mkdirSync(externalSkill)
  fs.writeFileSync(path.join(externalSkill, "SKILL.md"), "external skill must remain unchanged")
  fs.writeFileSync(path.join(externalSkill, "keep.txt"), "external extra must remain unchanged")
  const linkedDirectory = path.join(directory, "init-deep")
  fs.rmSync(linkedDirectory, { recursive: true })
  directoryLink(externalSkill, linkedDirectory)

  await plugin.config(config)
  assertCompleteCatalog(directory)
  assert.equal(
    fs.readFileSync(path.join(externalSkill, "SKILL.md"), "utf8"),
    "external skill must remain unchanged"
  )
  assert.equal(
    fs.readFileSync(path.join(externalSkill, "keep.txt"), "utf8"),
    "external extra must remain unchanged"
  )

  if (process.platform !== "win32") {
    const linkedSkill = path.join(directory, "ast-grep", "SKILL.md")
    const externalDocument = path.join(external, "outside-SKILL.md")
    fs.writeFileSync(externalDocument, fs.readFileSync(linkedSkill))
    fs.unlinkSync(linkedSkill)
    fs.symlinkSync(externalDocument, linkedSkill, "file")

    await plugin.config(config)
    assertCompleteCatalog(directory)
    assert.equal(
      fs.readFileSync(path.join(directory, "ast-grep", "SKILL.md"), "utf8"),
      fs.readFileSync(externalDocument, "utf8")
    )
    assert.equal(fs.lstatSync(linkedSkill).isSymbolicLink(), false)

    const manifestPath = path.join(directory, ".manifest.json")
    const externalManifest = path.join(external, "outside-manifest.json")
    fs.writeFileSync(externalManifest, fs.readFileSync(manifestPath))
    fs.unlinkSync(manifestPath)
    fs.symlinkSync(externalManifest, manifestPath, "file")

    await plugin.config(config)
    assertCompleteCatalog(directory)
    assert.equal(fs.lstatSync(manifestPath).isSymbolicLink(), false)
    assert.deepEqual(
      JSON.parse(fs.readFileSync(externalManifest, "utf8")),
      JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    )
  }
})

test("V1 removes a publication lock when owner initialization fails", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const config = { skills: { paths: [] }, mcp: {} }
  await plugin.config(config)
  const directory = materializedDirectory(config, storage)
  const lockPath = path.join(renderedDirectory(storage), `.${path.basename(directory)}.lock`)
  fs.writeFileSync(path.join(directory, "init-deep", "SKILL.md"), "force a fresh publication")

  let injected = false
  const originalFstat = fs.fstatSync
  const fstat = t.mock.method(fs, "fstatSync", (descriptor, ...args) => {
    if (!injected) {
      injected = true
      throw new Error("injected lock owner initialization failure")
    }
    return originalFstat(descriptor, ...args)
  })
  t.mock.method(console, "error", () => {})
  await assert.rejects(plugin.config(config), /injected lock owner initialization failure/)
  assert.equal(injected, true)
  assert.equal(fs.existsSync(lockPath), false, "a failed lock owner must not block later writers")

  fstat.mock.restore()
  await plugin.config(config)
  assertCompleteCatalog(directory)
})

test("V1 same-home concurrent writers publish one complete catalog and recover staging", async (t) => {
  const dataHome = makeStorage(t)
  const home = path.join(dataHome, "shared home")
  fs.mkdirSync(home, { recursive: true })
  const versionRoot = path.join(
    dataHome,
    "opencode",
    "storage",
    "omagents",
    "rendered-skills",
    CORE_VERSION
  )
  const interrupted = path.join(versionRoot, ".staging-2147483647-interrupted")
  fs.mkdirSync(path.join(interrupted, "partial-skill"), { recursive: true })
  fs.writeFileSync(path.join(interrupted, "partial-skill", "SKILL.md"), "incomplete")

  const [directoryA, directoryB] = await Promise.all([
    runV1Child({ dataHome, home }),
    runV1Child({ dataHome, home }),
  ])
  assert.equal(directoryA, directoryB)
  assertCompleteCatalog(directoryA)
  assert.deepEqual(
    fs
      .readdirSync(versionRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
      .map((entry) => entry.name),
    [path.basename(directoryA)]
  )
  assert.equal(fs.existsSync(interrupted), false, "abandoned staging was recovered")
  assert.equal(
    fs
      .readdirSync(versionRoot)
      .some((name) => name.startsWith(".staging-") || name.endsWith(".lock")),
    false,
    "no staging or publication lock remains after both writers finish"
  )
})

test("V1 materialization failure is visible and never falls back to raw bundled paths", async (t) => {
  const storage = makeStorage(t)
  const userSkills = path.join(storage, "user-skills")
  fs.writeFileSync(path.join(storage, "rendered-skills"), "cache root is not a directory")
  const plugin = await makePlugin(storage)
  const errors = []
  t.mock.method(console, "error", (...args) => errors.push(args.join(" ")))

  const config = { skills: { paths: [userSkills] }, mcp: {} }
  await assert.rejects(plugin.config(config), /V1 skill materialization failed/)
  assert.ok(errors.some((line) => line.includes("V1 skill materialization failed")))
  assert.deepEqual(config.skills.paths, [userSkills])
  assert.equal(config.skills.paths.includes(CORE_PATHS.skillsDir), false)
  assert.equal(config.skills.paths.includes(path.join(CORE_PATHS.superpowersDir, "skills")), false)
})

test("V1 PATH includes the init-deep helper and shared scripts", async (t) => {
  const storage = makeStorage(t)
  const plugin = await makePlugin(storage)
  const output = { env: { PATH: "" } }
  await plugin["shell.env"]({}, output)

  const entries = output.env.PATH.split(path.delimiter)
  assert.ok(entries.includes(path.join(CORE_PATHS.skillsDir, "init-deep", "scripts")))
  assert.ok(entries.includes(path.join(CORE_PATHS.skillsDir, "_shared", "scripts")))
})
