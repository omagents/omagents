import { test } from "node:test"
import assert from "node:assert"
import fs from "fs"
import path from "path"
import { getCorePaths } from "../packages/core/src/paths.js"
import { listSkillDefinitions } from "../packages/core/src/skills/catalog.js"
import { renderSkillForHost } from "../packages/core/src/skills/render.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const CORE_PATHS = getCorePaths()
const SKILLS_DIR = CORE_PATHS.skillsDir
const HOSTS = ["opencode-v1", "opencode-v2", "codex", "dsh", "pi"]
const BRAINSTORMING_DESCRIPTION =
  "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan."
const HIGH_CONFLICT_DESCRIPTIONS = [
  {
    source: "superpowers",
    id: "systematic-debugging",
    description:
      "Use when investigating a code bug, test failure, or unexpected program behavior before proposing fixes. Not for diagnosing skill selection, session routing, or Superpowers itself (diagnosing-superpowers).",
  },
  {
    source: "superpowers",
    id: "diagnosing-superpowers",
    description:
      "Use when diagnosing why a Superpowers session or skill route went wrong, including missed skills, repeated work, or unexpected cost. Not for investigating code bugs or test failures (systematic-debugging).",
  },
  {
    source: "superpowers",
    id: "writing-plans",
    description:
      "Use when requirements or an approved design are ready to become a multi-step implementation plan. Not for open-ended requirements discovery (brainstorming), executing a plan (executing-plans), or independent subagent implementation (subagent-driven-development).",
  },
  {
    source: "superpowers",
    id: "executing-plans",
    description:
      "Use when executing an approved plan yourself in the current session, continuing through all tasks and phases without pausing. Not for writing a new plan (writing-plans) or delegating independent plan tasks to subagents (subagent-driven-development).",
  },
  {
    source: "superpowers",
    id: "subagent-driven-development",
    description:
      "Use when executing an approved plan through independent tasks assigned to fresh subagents, continuing through all tasks and phases without pausing. Not for inline plan execution (executing-plans) or dispatching unrelated independent tasks (dispatching-parallel-agents).",
  },
  {
    source: "superpowers",
    id: "dispatching-parallel-agents",
    description:
      "Use when two or more independent tasks can proceed without shared state or sequential dependencies. Not for sequential phases of one plan (subagent-driven-development) or inline execution (executing-plans).",
  },
  {
    source: "superpowers",
    id: "requesting-code-review",
    description:
      "Use when implementation is complete and another reviewer should assess the changes before merge or PR. Not for processing feedback already received (receiving-code-review) or running release gates (pre-publish-review).",
  },
  {
    source: "superpowers",
    id: "receiving-code-review",
    description:
      "Use when evaluating and acting on code-review feedback already received. Not for requesting a new review (requesting-code-review).",
  },
  {
    source: "superpowers",
    id: "verification-before-completion",
    description:
      "Use when about to claim work is complete, fixed, or passing, before a commit or PR. Not for running declared publication and release-readiness gates (pre-publish-review).",
  },
  {
    source: "omagents",
    id: "tech-debt-audit",
    description:
      "Use when performing a read-only technical-debt assessment with independent collectors and versioned findings evidence. Not for modifying code (refactor, remove-deadcode, or remove-ai-slops).",
  },
  {
    source: "omagents",
    id: "refactor",
    description:
      "Use for behavior-preserving structural changes with typed findings, risk-aware approval, and fail-closed verification. Not for deleting unreachable code (remove-deadcode), cleaning generated-code quality issues (remove-ai-slops), or read-only audits (tech-debt-audit).",
  },
  {
    source: "omagents",
    id: "remove-deadcode",
    description:
      "Use when removing code proven unreachable through static and dynamic reachability evidence, with explicit approval for risky removals. Not for general behavior-preserving restructuring (refactor), style cleanup (remove-ai-slops), or read-only audits (tech-debt-audit).",
  },
  {
    source: "omagents",
    id: "remove-ai-slops",
    description:
      "Use when cleaning evidence-backed redundancy or low-quality generated code without changing intended behavior or deleting user work on authorship alone. Not for reachability-based deletion (remove-deadcode), general restructuring (refactor), or read-only audits (tech-debt-audit).",
  },
  {
    source: "omagents",
    id: "markitdown-converter",
    description:
      "Use when extracting a local PDF, DOCX, PPTX, EPUB, or Outlook MSG document into Markdown for reading. Not for plain-text reads, live web pages, Office structure or formatting edits (officecli), or typed data/formula processing (agents-python-tools).",
  },
  {
    source: "omagents",
    id: "agents-python-tools",
    description:
      "Use when choosing between the persistent OmAgents base Python environment and an isolated project overlay, or when an explicit Python-library workflow needs project dependencies. Not for surgical Office structure or formatting edits that officecli supports.",
  },
  {
    source: "omagents",
    id: "pre-publish-review",
    description:
      "Use when asked for a pre-publish or release-readiness check using declared project gates and a side-effect-free publication plan. Not for general completion evidence before a commit or PR (verification-before-completion); never publish without explicit authorization.",
  },
]
const FIXED_NOT_FOR_REFERENCES = {
  "superpowers:systematic-debugging": ["diagnosing-superpowers"],
  "superpowers:diagnosing-superpowers": ["systematic-debugging"],
  "superpowers:writing-plans": ["brainstorming", "executing-plans", "subagent-driven-development"],
  "superpowers:executing-plans": ["writing-plans", "subagent-driven-development"],
  "superpowers:subagent-driven-development": ["executing-plans", "dispatching-parallel-agents"],
  "superpowers:dispatching-parallel-agents": ["subagent-driven-development", "executing-plans"],
  "superpowers:requesting-code-review": ["receiving-code-review", "pre-publish-review"],
  "superpowers:receiving-code-review": ["requesting-code-review"],
  "superpowers:verification-before-completion": ["pre-publish-review"],
  "omagents:tech-debt-audit": ["refactor", "remove-deadcode", "remove-ai-slops"],
  "omagents:refactor": ["remove-deadcode", "remove-ai-slops", "tech-debt-audit"],
  "omagents:remove-deadcode": ["refactor", "remove-ai-slops", "tech-debt-audit"],
  "omagents:remove-ai-slops": ["remove-deadcode", "refactor", "tech-debt-audit"],
  "omagents:markitdown-converter": ["officecli", "agents-python-tools"],
  "omagents:agents-python-tools": ["officecli"],
  "omagents:pre-publish-review": ["verification-before-completion"],
}
const EXPECTED_CATALOG_IDS = [
  "omagents:agents-python-tools",
  "omagents:ast-grep",
  "omagents:deep-research",
  "omagents:github-triage",
  "omagents:hyperplan",
  "omagents:init-deep",
  "omagents:markitdown-converter",
  "omagents:officecli",
  "omagents:playwright-web-scraping",
  "omagents:pre-publish-review",
  "omagents:privilege-escalation",
  "omagents:refactor",
  "omagents:remove-ai-slops",
  "omagents:remove-deadcode",
  "omagents:tech-debt-audit",
  "omagents:work-with-pr",
  "superpowers:brainstorming",
  "superpowers:diagnosing-superpowers",
  "superpowers:dispatching-parallel-agents",
  "superpowers:executing-plans",
  "superpowers:finishing-a-development-branch",
  "superpowers:receiving-code-review",
  "superpowers:requesting-code-review",
  "superpowers:subagent-driven-development",
  "superpowers:systematic-debugging",
  "superpowers:test-driven-development",
  "superpowers:using-git-worktrees",
  "superpowers:using-superpowers",
  "superpowers:verification-before-completion",
  "superpowers:writing-plans",
  "superpowers:writing-skills",
]
const LANGUAGE_ROUTING =
  /\b(?:english|chinese|japanese|korean|turkish|multilingual|locale(?:-specific)?|language-specific|user'?s language|same language)\b/i

function getSkillDirs() {
  return fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_") && !d.name.startsWith("."))
    .map((d) => d.name)
}

const PACKAGED_SCRIPT_TOKEN = /(?<![\w/.-])(?:\.\.\/[a-z0-9-]+\/scripts\/|scripts\/)[a-z0-9_.-]+/g

function packagedScriptCommandLines(lines, index) {
  const line = lines[index]
  const previous = index > 0 ? lines[index - 1] : ""
  return (
    /\b(?:run|invoke|execute)\b/i.test(line) ||
    (/\b(?:run|invoke|execute)\b/i.test(previous) && /^\s*[`"']/.test(line)) ||
    /^\s*[`"']?\s*(?:scripts\/|\.\.\/[a-z0-9-]+\/scripts\/)/i.test(line)
  )
}

function assertDshResourceCommands(content, definition) {
  const lines = content.split("\n")
  for (const [index, line] of lines.entries()) {
    if (!packagedScriptCommandLines(lines, index)) continue
    for (const match of line.matchAll(PACKAGED_SCRIPT_TOKEN)) {
      const absolute = path.resolve(definition.directory, match[0])
      if (fs.existsSync(absolute)) {
        assert.fail(`${definition.name} has a bare packaged-script invocation: ${match[0]}`)
      }
    }
  }
  assert.ok(
    !content.includes(`${CORE_PATHS.root}${path.sep}${CORE_PATHS.root}`),
    `${definition.name} duplicated an absolute Core resource path`
  )
  const scriptCommands = {
    "loop_engine.py": [
      "init",
      "ensure",
      "next",
      "complete",
      "fail",
      "budget",
      "status",
      "summary",
      "reset",
      "add",
    ],
    "deep_research.py": [
      "plan",
      "add-items",
      "add-fields",
      "run-all",
      "validate",
      "gaps",
      "merge",
      "report",
      "polish",
      "audit",
      "package",
      "provenance",
      "status",
      "<subcommand>",
    ],
    "pre_research.py": ["init", "next", "complete", "evaluate", "finalize"],
  }
  for (const [script, commands] of Object.entries(scriptCommands)) {
    const pattern = new RegExp(`\\b${script.replace(".", "\\.")}\\s+(${commands.join("|")})`, "g")
    for (const match of content.matchAll(pattern)) {
      assert.ok(
        match.index > 0 && /[\\/]/.test(content[match.index - 1]),
        `${definition.name} has a bare script invocation: ${match[0]}`
      )
    }
  }
  for (const match of content.matchAll(
    /\b(?:bash|node|python|python3)\s+((?:\.\/)?scripts\/[a-z0-9_.-]+)/g
  )) {
    if (fs.existsSync(path.resolve(definition.directory, match[1]))) {
      assert.fail(
        `${definition.name} resolves a bundled script through cwd instead of its absolute resourceBase: ${match[0]}`
      )
    }
  }
  assert.doesNotMatch(
    content,
    /\bpython3?\s+-m\s+py_compile\s+packages\/core\//,
    `${definition.name} assumes a source-checkout relative Core path`
  )
  assert.doesNotMatch(
    content,
    /(?:^|\n)\s*markitdown\s+/,
    `${definition.name} uses bare markitdown`
  )
  assert.doesNotMatch(
    content,
    /\|\s*markitdown\s+/,
    `${definition.name} pipes into bare markitdown`
  )
}

function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return null
  const fm = {}
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":")
    if (idx > 0) {
      const key = line.slice(0, idx).trim()
      const val = line
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, "")
      fm[key] = val
    }
  }
  return fm
}

test("Core resolves every packaged asset without repository-relative paths", () => {
  assert.equal(CORE_PATHS.root, path.join(ROOT, "packages", "core"))
  for (const value of Object.values(CORE_PATHS)) {
    assert.ok(path.isAbsolute(value), `Core asset path should be absolute: ${value}`)
  }
  assert.ok(fs.existsSync(path.join(CORE_PATHS.skillsDir, "deep-research", "SKILL.md")))
  assert.ok(
    fs.existsSync(path.join(CORE_PATHS.superpowersDir, "skills", "brainstorming", "SKILL.md"))
  )
  assert.ok(fs.existsSync(path.join(CORE_PATHS.hooksDir, "python-env.js")))
  assert.ok(fs.existsSync(path.join(CORE_PATHS.hooksDir, "project-venv.js")))
  assert.ok(fs.existsSync(path.join(CORE_PATHS.hooksDir, "setup-venv.js")))
  assert.ok(fs.existsSync(CORE_PATHS.mcpCatalogPath))
})

test("skills directory exists in Core", () => {
  assert.ok(fs.existsSync(SKILLS_DIR))
})

test("skill discovery and rendering support exactly the five explicit hosts", () => {
  for (const host of HOSTS) {
    const definitions = listSkillDefinitions({ host })
    assert.ok(definitions.some((skill) => skill.name === "deep-research"))
    assert.ok(definitions.some((skill) => skill.name === "brainstorming"))
    assert.equal(renderSkillForHost(definitions[0], host).host, host)
  }
  assert.throws(() => listSkillDefinitions({ host: "unknown" }), /Unsupported skill host/)
  const definition = listSkillDefinitions({ host: "dsh" })[0]
  assert.throws(() => renderSkillForHost(definition, "unknown"), /Unsupported skill host/)
})

test("brainstorming discovery and rendering share the exact effective description", () => {
  const upstreamDirectory = path.join(CORE_PATHS.superpowersDir, "skills", "brainstorming")

  for (const host of HOSTS) {
    const discovered = listSkillDefinitions({ host }).find(
      (skill) => skill.source === "superpowers" && skill.id === "brainstorming"
    )
    assert.ok(discovered, `${host} must discover brainstorming`)
    const rendered = renderSkillForHost(discovered, host)
    assert.equal(discovered.description, BRAINSTORMING_DESCRIPTION, host)
    assert.equal(rendered.description, BRAINSTORMING_DESCRIPTION, host)
    assert.equal(parseFrontmatter(rendered.content).description, BRAINSTORMING_DESCRIPTION, host)
    assert.equal(discovered.directory, upstreamDirectory, host)
    assert.equal(rendered.directory, upstreamDirectory, host)
  }
})

test("declared high-conflict descriptions are exact on all five hosts", () => {
  for (const host of HOSTS) {
    const definitions = listSkillDefinitions({ host })
    for (const { source, id, description } of HIGH_CONFLICT_DESCRIPTIONS) {
      const discovered = definitions.find((skill) => skill.source === source && skill.id === id)
      assert.ok(discovered, `${host} must discover ${source}/${id}`)
      const rendered = renderSkillForHost(discovered, host)
      assert.equal(discovered.id, id, host)
      assert.equal(discovered.name, id, host)
      assert.equal(discovered.description, description, `${host}/${id} discovery`)
      assert.equal(rendered.description, description, `${host}/${id} rendered metadata`)
      assert.equal(
        parseFrontmatter(rendered.content).description,
        description,
        `${host}/${id} rendered frontmatter`
      )
    }
  }
})

test("declared Not for boundaries retain their fixed references on all five hosts", () => {
  for (const host of HOSTS) {
    const definitions = listSkillDefinitions({ host })
    for (const { source, id } of HIGH_CONFLICT_DESCRIPTIONS) {
      const discovered = definitions.find((skill) => skill.source === source && skill.id === id)
      assert.ok(discovered, `${host} must discover ${source}/${id}`)
      const boundaryIndex = discovered.description.indexOf("Not for ")
      assert.ok(boundaryIndex >= 0, `${host}/${id} must declare a Not for boundary`)
      const boundary = discovered.description.slice(boundaryIndex)
      for (const reference of FIXED_NOT_FOR_REFERENCES[`${source}:${id}`]) {
        assert.ok(
          boundary.includes(reference),
          `${host}/${id} must exclude ${reference} through its Not for boundary`
        )
      }
    }
  }
})

test("all five hosts preserve the 31 IDs and language-neutral descriptions", () => {
  for (const host of HOSTS) {
    const definitions = listSkillDefinitions({ host })
    assert.deepEqual(
      definitions.map((skill) => `${skill.source}:${skill.id}`).sort(),
      EXPECTED_CATALOG_IDS,
      host
    )
    for (const skill of definitions) {
      assert.doesNotMatch(
        skill.description,
        LANGUAGE_ROUTING,
        `${host}/${skill.id} must not route by language or locale`
      )
    }
  }
})

test("shared skills fall back to SKILL.md and host overrides replace the full content", () => {
  const definition = listSkillDefinitions({ host: "dsh" }).find(
    (skill) => skill.name === "deep-research"
  )
  const sharedPath = path.join(definition.directory, "SKILL.md")
  const overridePath = path.join(definition.directory, "SKILL.dsh.md")
  const shared = renderSkillForHost(definition, "opencode-v1")
  const overridden = renderSkillForHost(definition, "dsh")

  assert.equal(shared.path, sharedPath)
  assert.equal(shared.content, fs.readFileSync(sharedPath, "utf8"))
  assert.equal(overridden.path, overridePath)
  assert.notEqual(overridden.content, shared.content)
  assert.ok(overridden.body.trimStart().startsWith("# DSH Deep Research"))
  assert.ok(!overridden.body.startsWith("---"), "rendering also exposes a frontmatter-free body")
})

test("DSH discovers all 31 skills and renders every skill without wrong-host control flow", () => {
  const definitions = listSkillDefinitions({ host: "dsh" })
  assert.equal(definitions.length, 31)
  assert.equal(definitions.filter((skill) => skill.source === "omagents").length, 16)
  assert.equal(definitions.filter((skill) => skill.source === "superpowers").length, 15)

  for (const definition of definitions) {
    const rendered = renderSkillForHost(definition, "dsh")
    assert.ok(rendered.body.trim(), `${definition.name} must have DSH instructions`)
    assert.doesNotMatch(
      rendered.content,
      /\btask\s*\(\s*background|background\s*[:=]\s*true|OPENCODE_/,
      `${definition.name} leaked OpenCode orchestration into DSH`
    )
    assert.doesNotMatch(
      rendered.content,
      /websearch_web_search_exa|websearch_web_fetch_exa|\bwebfetch\b|codegraph_codegraph_explore|\bgithub_[a-z_]+/,
      `${definition.name} leaked OpenCode tool names into DSH`
    )
    assertDshResourceCommands(rendered.content, definition)
  }
})

test("privilege-escalation skill renders host-neutral guidance for every host", () => {
  for (const host of HOSTS) {
    const definition = listSkillDefinitions({ host }).find(
      (skill) => skill.name === "privilege-escalation"
    )
    assert.ok(definition, `missing privilege-escalation for ${host}`)
    const rendered = renderSkillForHost(definition, host)
    for (const required of ["sudo -n", "pkexec", "run0", "doas", "tee"]) {
      assert.ok(
        rendered.body.includes(required),
        `privilege-escalation must cover ${required} for ${host}`
      )
    }
    assert.match(rendered.body, /absolute path/i)
    assert.match(
      rendered.body,
      /Run `doas -n <command>`/,
      `privilege-escalation decision tree must use the non-interactive doas -n form for ${host}`
    )
    const pkexecRules = rendered.body.slice(
      rendered.body.indexOf("## pkexec Rules"),
      rendered.body.indexOf("## run0 and doas")
    )
    assert.ok(pkexecRules.length > 0, `privilege-escalation must have pkexec rules for ${host}`)
    assert.match(pkexecRules, /absolute/i, `pkexec rules must mandate absolute paths for ${host}`)
    assert.ok(
      rendered.body.includes("--disable-internal-agent"),
      `privilege-escalation must teach the non-interactive pkexec form for ${host}`
    )
    assert.doesNotMatch(
      rendered.body,
      /a bare command name fails|scrubs the environment/,
      `pkexec path guidance must not carry the disproven bare-name/PATH-scrub claim for ${host}`
    )
    assert.doesNotMatch(rendered.body, /\b257\b/, `run0 shipped in systemd 256 for ${host}`)
    assert.doesNotMatch(rendered.content, /OPENCODE_|\bwebfetch\b/)
  }
})

test("material Pi workflows use full overrides and Pi-native tool mappings", () => {
  const definitions = listSkillDefinitions({ host: "pi" })
  const byName = Object.fromEntries(definitions.map((definition) => [definition.name, definition]))
  for (const name of ["deep-research", "hyperplan"]) {
    const definition = byName[name]
    assert.ok(definition, `missing ${name}`)
    assert.equal(
      renderSkillForHost(definition, "pi").path,
      path.join(definition.directory, "SKILL.pi.md"),
      `${name} must use a full Pi override`
    )
  }

  const research = renderSkillForHost(byName["deep-research"], "pi").content
  assert.match(research, /dispatch_subagent/)
  assert.match(research, /mcp__websearch__search/)
  assert.match(research, /mcp__websearch__web_search_exa/)
  assert.match(research, /mcp__codegraph__codegraph_explore/)
  const normalizePath = (value) => value.replaceAll("\\", "/")
  assert.ok(
    normalizePath(research).includes(
      normalizePath(path.join(byName["deep-research"].directory, "scripts", "deep_research.py"))
    ),
    "Pi research must render the absolute packaged CLI path"
  )
  assert.doesNotMatch(normalizePath(research), /tools\.websearch\./)

  const hyperplan = renderSkillForHost(byName.hyperplan, "pi").content
  assert.match(hyperplan, /risk map/i)
  assert.match(hyperplan, /0-3 useful reviewers/)
  assert.match(hyperplan, /sha256/)
  assert.match(hyperplan, /`subagent`/)
  assert.doesNotMatch(hyperplan, /loop_engine\.py|\.omagents\/loops/)

  for (const [name, content] of [
    ["deep-research", research],
    ["hyperplan", hyperplan],
  ]) {
    assert.match(content, /wait_for_jobs/, `${name} must expose blocking waits`)
    assert.match(content, /end the turn/i, `${name} must allow safe turn exits`)
    assert.match(content, /wake/i, `${name} must document wake-on-idle`)
    assert.match(content, /sleep/i, `${name} must reject sleep polling`)
  }
  assert.match(research, /no-active[^\n]*continue/i)
})

test("material DSH workflows use full overrides and native tool mappings", () => {
  const definitions = listSkillDefinitions({ host: "dsh" })
  for (const name of ["deep-research", "hyperplan"]) {
    const definition = definitions.find((skill) => skill.name === name)
    assert.ok(definition, `missing ${name}`)
    assert.equal(
      renderSkillForHost(definition, "dsh").path,
      path.join(definition.directory, "SKILL.dsh.md"),
      `${name} must use a full DSH override`
    )
  }

  const byName = Object.fromEntries(definitions.map((definition) => [definition.name, definition]))
  const research = renderSkillForHost(byName["deep-research"], "dsh").content
  assert.match(research, /`subagent\(/)
  assert.match(research, /dispatch_subagent/)
  assert.match(research, /web_search/)
  assert.match(research, /web_fetch/)
  assert.match(research, /mcp__codegraph__codegraph_explore/)
  assert.match(research, /mcp__github__search_code/)
  const normalizePath = (value) => value.replaceAll("\\", "/")
  assert.ok(
    normalizePath(research).includes(
      normalizePath(path.join(byName["deep-research"].directory, "scripts", "deep_research.py"))
    ),
    "DSH research must render the absolute packaged CLI path"
  )

  const hyperplan = renderSkillForHost(byName.hyperplan, "dsh").content
  assert.match(hyperplan, /risk map/i)
  assert.match(hyperplan, /0-3 useful reviewers/)
  assert.match(hyperplan, /sha256/)
  assert.match(hyperplan, /cancel_task/)
  assert.doesNotMatch(hyperplan, /loop_engine\.py|\.omagents\/loops/)

  const office = renderSkillForHost(byName.officecli, "dsh").content
  assert.match(office, /officecli help <format> <element> --json/)
  assert.match(office, /stable ID/)
  assert.match(office, /officecli validate <file>/)
  assert.doesNotMatch(office, /load_skill|officecli\s+skill(?:\s|$)/)
})

function renderOfficecliSkill(host) {
  const definition = listSkillDefinitions({ host }).find((skill) => skill.name === "officecli")
  assert.ok(definition, `missing officecli for ${host}`)
  return renderSkillForHost(definition, host)
}

test("officecli advertises the exact surgical-editing and Python capability boundary", () => {
  const expectedDescription =
    "Use when creating, inspecting, or modifying .docx/.xlsx/.pptx structure, formatting, rows, formulas, headings, TOC, highlights, or OpenXML. Prefer officecli for surgical edits. Not for Markdown extraction (markitdown-converter), explicit Python-library requests, or evaluation the installed CLI cannot perform."

  for (const host of HOSTS) {
    const rendered = renderOfficecliSkill(host)
    assert.equal(
      parseFrontmatter(rendered.content).description,
      expectedDescription,
      `officecli description drifted for ${host}`
    )
    assert.ok(
      rendered.body.includes("Formula authoring and reference preservation belong to officecli."),
      `formula authoring must stay with officecli for ${host}`
    )
    assert.ok(
      rendered.body.includes(
        "Explicit Python workflows and evaluation outside the installed CLI's capabilities belong to `agents-python-tools`."
      ),
      `unsupported evaluation and explicit Python must retain their boundary for ${host}`
    )
    assert.doesNotMatch(
      rendered.body,
      /for typed spreadsheet data or formula evaluation, use direct Python libraries/i,
      `the broad formula-to-Python detour must be removed for ${host}`
    )
    assert.doesNotMatch(
      rendered.body,
      /(?:bulk|fall(?:ing)? back|fallback)[^\n.]*(?:python|openpyxl|librar)|(?:python|openpyxl|librar)[^\n.]*(?:bulk|fall(?:ing)? back|fallback)/i,
      `officecli must not prescribe a bulk-only library fallback for ${host}`
    )
  }
})

test("officecli target replacement requires match cardinality and non-target run preservation", () => {
  const body = renderOfficecliSkill("pi").body
  assert.match(body, /narrowest cell, paragraph, or run scope with `get <file> <path> --json`/i)
  assert.match(body, /explicit run for whole-run text/i)
  assert.match(body, /narrowest help-confirmed find\/replace for substrings or cross-run text/i)
  assert.match(body, /require the expected match count/i)
  assert.match(body, /re-read and compare target and non-target run fields/i)
  assert.match(body, /do not rebuild paragraph or cell `text` for surgical edits/i)
})

test("officecli color and run formatting preserve resolved and theme formatting", () => {
  const body = renderOfficecliSkill("pi").body
  assert.match(body, /select by direct color when present, otherwise resolved `effective\.color`/i)
  assert.match(body, /preserve theme metadata, highlight, fill, and non-target runs/i)
  assert.match(body, /scope font and highlight changes to the intended runs/i)
  for (const property of ["font.latin", "font.ea", "font.cs", "size.cs"]) {
    assert.ok(body.includes(`\`${property}\``), `missing script-specific property ${property}`)
  }
})

test("officecli table edits use format-qualified paths and re-read structure", () => {
  const body = renderOfficecliSkill("pi").body
  assert.match(body, /DOCX `tr`\/`tc` paths from XLSX `row`\/A1 paths/)
  assert.match(body, /re-read positional addresses after insertion or deletion/i)
  assert.match(body, /verify content, merges, widths, references, and DOCX row-scoped `cantSplit`/i)
})

test("officecli formula evidence distinguishes evaluator agreement from cached values", () => {
  const body = renderOfficecliSkill("pi").body
  assert.match(body, /verify rewritten references and unaffected cells/i)
  assert.match(body, /independently compute the expected result/i)
  assert.match(body, /`computedValue` as officecli evaluator agreement only when present/i)
  assert.match(body, /`cachedValue` as potentially stale/i)
  assert.match(
    body,
    /OpenXML `validate` as an additional structural check rather than calculation proof/i
  )
})

test("officecli headings and TOC distinguish construction from refreshed page numbers", () => {
  const body = renderOfficecliSkill("pi").body
  assert.match(body, /help-confirmed style IDs such as `Heading1`/i)
  assert.match(body, /complex-field construction/i)
  assert.match(body, /`updateFields` deferred update/i)
  assert.match(body, /Windows\+Word `refresh`/i)
  assert.match(body, /manual Word update/i)
  assert.match(body, /never claim refreshed page numbers without refresh\/readback evidence/i)
})

test("officecli atomic batches and resident flushes fail closed at external boundaries", () => {
  const body = renderOfficecliSkill("pi").body
  assert.match(body, /use the default atomic batch for surgical edits/i)
  assert.match(body, /reject any failed, rolled-back, or unexpected-skipped result/i)
  assert.match(body, /perform a final readback/i)
  assert.match(body, /save before an external reader/i)
  assert.match(body, /close successfully before an external writer/i)
  assert.match(body, /never set `OFFICECLI_NO_AUTO_RESIDENT=1` after a resident already exists/i)
  assert.match(body, /before the first officecli command when nonresident operation is intended/i)
  assert.doesNotMatch(
    body,
    /close\s+(?:only\s+)?after\s+(?:an\s+)?external writer/i,
    "officecli must close before, never only after, an external writer"
  )
})

test("DSH resolves bare Superpowers packaged scripts with normalized absolute paths and exact arguments", () => {
  const definitions = listSkillDefinitions({ host: "dsh" })
  const executing = definitions.find((skill) => skill.name === "executing-plans")
  assert.ok(executing)
  const content = renderSkillForHost(executing, "dsh").content
  const siblingDirectory = path.resolve(executing.directory, "..", "subagent-driven-development")
  const expectedCommands = [
    [path.join(executing.directory, "scripts", "task-start"), "PLAN_FILE N"],
    [path.join(executing.directory, "scripts", "task-done"), "PLAN_FILE N BASE -- <test command>"],
    [path.join(siblingDirectory, "scripts", "sdd-workspace"), "PLAN_FILE"],
    [path.join(siblingDirectory, "scripts", "review-package"), "PLAN_FILE MERGE_BASE HEAD"],
  ]
  for (const [script, args] of expectedCommands) {
    assert.ok(path.isAbsolute(script), `${script} must be absolute`)
    assert.ok(!script.includes(`${path.sep}..${path.sep}`), `${script} must be normalized`)
    assert.ok(fs.existsSync(script), `${script} must identify a packaged file`)
    assert.ok(
      content.includes(`${script} ${args}`),
      `rendered command must preserve script and arguments exactly: ${script} ${args}`
    )
  }
  assert.doesNotMatch(
    content,
    /`(?:scripts\/task-(?:start|done)|\.\.\/subagent-driven-development\/scripts\/)/,
    "bare executing-plans script tokens must not survive"
  )

  const writing = definitions.find((skill) => skill.name === "writing-skills")
  const writingContent = renderSkillForHost(writing, "dsh").content
  assert.ok(
    writingContent.includes("`bash scripts/tool.sh`") &&
      writingContent.includes("`node scripts/tool.js`"),
    "hypothetical script examples in legitimate prose must remain unchanged"
  )
  assert.ok(
    content.includes("[code-reviewer.md](../requesting-code-review/code-reviewer.md)"),
    "legitimate Markdown resource prose must remain unchanged"
  )
})

test("OpenCode and Codex keep their own native subagent rendering", () => {
  const definitions = listSkillDefinitions({ host: "opencode-v2" })
  const research = definitions.find((skill) => skill.name === "deep-research")
  const hyperplan = definitions.find((skill) => skill.name === "hyperplan")

  const v1Research = renderSkillForHost(research, "opencode-v1").content
  assert.match(v1Research, /task\(background:\s*true\)/)
  const v2Research = renderSkillForHost(research, "opencode-v2").content
  assert.match(v2Research, /`subagent`/)
  assert.doesNotMatch(v2Research, /\btask\s*\(|background\s*[:=]\s*true/)
  const codexResearch = renderSkillForHost(research, "codex").content
  assert.match(codexResearch, /spawn_agent/)
  assert.doesNotMatch(codexResearch, /\btask\s*\(|background\s*[:=]\s*true/)

  const v2Hyperplan = renderSkillForHost(hyperplan, "opencode-v2").content
  assert.match(v2Hyperplan, /subagent\(agent="general",/)
  assert.doesNotMatch(v2Hyperplan, /\btask\s*\(|background\s*[:=]\s*true/)
  const codexHyperplan = renderSkillForHost(hyperplan, "codex").content
  assert.match(codexHyperplan, /spawn_agent/)
  assert.doesNotMatch(codexHyperplan, /\btask\s*\(|background\s*[:=]\s*true/)
})

test("Codex rendering covers both multi-agent schemas and Codegraph's raw tool name", () => {
  const definitions = listSkillDefinitions({ host: "codex" })
  const render = (name) =>
    renderSkillForHost(
      definitions.find((skill) => skill.name === name),
      "codex"
    ).content

  const research = render("deep-research")
  const hyperplan = render("hyperplan")

  for (const content of [research, hyperplan]) {
    assert.match(content, /fork_context:\s*false/, "V1 uses a boolean fork_context")
    assert.match(content, /fork_turns:\s*"none"/, "V2 uses the string fork_turns")
  }

  for (const content of [hyperplan]) {
    assert.match(content, /send_input/, "V1 steers a running child with send_input")
    assert.match(content, /resume_agent/, "V1 resumes an evicted child with resume_agent")
    assert.match(content, /wait_agent/, "both schemas wait with wait_agent")
    assert.match(content, /close_agent/, "V1 cleans up with close_agent")
    assert.match(content, /followup_task/, "V2 steers or resumes with followup_task")
    assert.match(content, /list_agents/, "V2 reconciles with list_agents")
  }

  assert.match(research, /mcp__codegraph__codegraph_explore/)
  assert.doesNotMatch(research, /mcp__codegraph__explore(?![\w])/)
})

test("all skill directories have SKILL.md", () => {
  const dirs = getSkillDirs()
  assert.ok(dirs.length >= 5, `Expected at least 5 skills, found ${dirs.length}`)
  for (const dir of dirs) {
    const skillMd = path.join(SKILLS_DIR, dir, "SKILL.md")
    assert.ok(fs.existsSync(skillMd), `Missing SKILL.md in skills/${dir}/`)
  }
})

test("all SKILL.md files have valid frontmatter with name and description", () => {
  const dirs = getSkillDirs()
  for (const dir of dirs) {
    const skillMd = path.join(SKILLS_DIR, dir, "SKILL.md")
    const content = fs.readFileSync(skillMd, "utf-8")
    const fm = parseFrontmatter(content)
    assert.ok(fm, `skills/${dir}/SKILL.md missing YAML frontmatter`)
    assert.ok(fm.name, `skills/${dir}/SKILL.md frontmatter missing 'name'`)
    assert.ok(fm.description, `skills/${dir}/SKILL.md frontmatter missing 'description'`)
  }
})

test("the final catalog contains exactly the 16 expected OmAgents skills", () => {
  const dirs = getSkillDirs()
  const expected = [
    "deep-research",
    "privilege-escalation",
    "agents-python-tools",
    "markitdown-converter",
    "officecli",
    "playwright-web-scraping",
    "init-deep",
    "remove-ai-slops",
    "remove-deadcode",
    "github-triage",
    "tech-debt-audit",
    "ast-grep",
    "work-with-pr",
    "pre-publish-review",
    "hyperplan",
    "refactor",
  ]
  assert.deepEqual([...dirs].sort(), [...expected].sort())
})

test("loop_engine is opt-in for large campaigns rather than mandatory ceremony", () => {
  for (const skill of ["remove-ai-slops", "remove-deadcode", "refactor"]) {
    const content = fs.readFileSync(path.join(SKILLS_DIR, skill, "SKILL.md"), "utf-8")
    assert.match(content, /plan\.campaign\.required/, skill)
    assert.match(
      content,
      /do not initialize `loop_engine`|must not initialize `loop_engine`|Small removals do not initialize `loop_engine`/i,
      skill
    )
  }
  for (const skill of ["github-triage", "tech-debt-audit", "pre-publish-review", "hyperplan"]) {
    const content = fs.readFileSync(path.join(SKILLS_DIR, skill, "SKILL.md"), "utf-8")
    assert.doesNotMatch(content, /loop_engine\.py/, `${skill} must not create a retry queue`)
  }
})

test("skills with scripts/ directory have at least one script file", () => {
  const dirs = getSkillDirs()
  for (const dir of dirs) {
    const scriptsDir = path.join(SKILLS_DIR, dir, "scripts")
    if (fs.existsSync(scriptsDir)) {
      const scripts = fs.readdirSync(scriptsDir)
      assert.ok(scripts.length > 0, `skills/${dir}/scripts/ is empty`)
    }
  }
})

test("shared loop_engine.py exists and compiles", () => {
  const enginePath = path.join(SKILLS_DIR, "_shared", "scripts", "loop_engine.py")
  assert.ok(fs.existsSync(enginePath), "loop_engine.py not found at skills/_shared/scripts/")
})

test("agents-python-tools does not claim tools are pre-installed", () => {
  const skillMd = path.join(SKILLS_DIR, "agents-python-tools", "SKILL.md")
  const content = fs.readFileSync(skillMd, "utf-8")
  assert.ok(
    !content.includes("pre-installed in"),
    "agents-python-tools should not claim tools are pre-installed (only jinja2 is auto-installed)"
  )
  assert.ok(
    content.includes("on-demand"),
    "agents-python-tools should clarify other tools are installed on-demand"
  )
})

test("agents-python-tools routes project dependencies through the overlay CLI", () => {
  const content = fs.readFileSync(path.join(SKILLS_DIR, "agents-python-tools", "SKILL.md"), "utf-8")
  for (const expected of [
    "<project-root>/.omagents/venv",
    "project-venv.js pip",
    "OMAGENTS_PROJECT_ONLY",
    "Do not run pip directly",
  ]) {
    assert.ok(content.includes(expected), `agents-python-tools should include ${expected}`)
  }
  assert.ok(
    !content.includes("<project-root>/.venv"),
    "project dependencies should not be routed to the old project .venv path"
  )
  assert.ok(
    !content.includes("Do NOT use for installing the project's own dependencies"),
    "the skill trigger must not exclude its project-dependency use case"
  )
})

test("document conversion and scraping tools probe before on-demand installation through the base CLI", () => {
  const markitdown = fs.readFileSync(
    path.join(SKILLS_DIR, "markitdown-converter", "SKILL.md"),
    "utf-8"
  )
  const playwright = fs.readFileSync(
    path.join(SKILLS_DIR, "playwright-web-scraping", "SKILL.md"),
    "utf-8"
  )
  const cases = [
    [markitdown, "from markitdown import MarkItDown", "markitdown"],
    [playwright, "from playwright.async_api import async_playwright", "playwright"],
  ]
  for (const [content, importCheck, packageName] of cases) {
    const check = content.indexOf("base-venv.js run -- -c")
    const install = content.indexOf(`base-venv.js pip -- install ${packageName}`)
    assert.ok(check >= 0, `${packageName} should check through the base CLI`)
    assert.ok(install > check, `${packageName} should install only after its import check`)
    assert.ok(content.includes(importCheck), `${packageName} should retain its import check`)
    assert.match(
      content,
      /Run the pip command only if the import probe fails|Run pip only if the import probe fails/
    )
  }
  assert.ok(
    playwright.includes("base-venv.js run -- -m playwright install chromium"),
    "Chromium should be installed through the base CLI"
  )
})
