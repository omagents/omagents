import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  listSkillDefinitions,
  parseSkillFrontmatter,
  renderSkillForHost,
  SKILL_HOSTS,
  SUPERPOWERS_DOCS_PATH_PREFERENCE,
} from "../src/index.js"

function makeSkillFixture(t, source, content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-core-skill-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "fixture")
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, "SKILL.md"), content)
  return { id: "fixture", name: "fixture", source, directory }
}

const BRAINSTORMING_DESCRIPTION =
  "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan."
const BRAINSTORMING_DESCRIPTION_LINE = `description: ${JSON.stringify(BRAINSTORMING_DESCRIPTION)}`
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
const EFFECTIVE_DESCRIPTION_TRIGGER = /^Use (?:when|for|only when)\b|\bTrigger\b/
const EFFECTIVE_DESCRIPTION_MAX_UTF16_UNITS = 320
const FIXED_NOT_FOR_REFERENCES = {
  "superpowers:brainstorming": ["writing-plans"],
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
  "omagents:officecli": ["markitdown-converter"],
  "omagents:agents-python-tools": ["officecli"],
  "omagents:pre-publish-review": ["verification-before-completion"],
}

function effectiveDescriptionProblems(description) {
  const value = typeof description === "string" ? description : ""
  const problems = []
  if (!EFFECTIVE_DESCRIPTION_TRIGGER.test(value)) {
    problems.push("missing required Use/Trigger grammar")
  }
  if (value.length > EFFECTIVE_DESCRIPTION_MAX_UTF16_UNITS) {
    problems.push("exceeds 320 JavaScript UTF-16 code units")
  }
  return problems
}

const ALLOWED_SKILL_DOCUMENT_NAMES = new Set([
  "SKILL.md",
  ...SKILL_HOSTS.map((host) => `SKILL.${host}.md`),
])

function localeSkillDocumentSuffix(fileName) {
  if (ALLOWED_SKILL_DOCUMENT_NAMES.has(fileName)) return undefined
  return /^SKILL\.(.+)\.md$/.exec(fileName)?.[1]
}

function collectSkillDocumentNames(directory, names = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) collectSkillDocumentNames(entryPath, names)
    else if (entry.isFile()) names.push(entry.name)
  }
  return names
}

const SUPERPOWERS_DESCRIPTIONS = {
  brainstorming: BRAINSTORMING_DESCRIPTION,
  "systematic-debugging":
    "Use when investigating a code bug, test failure, or unexpected program behavior before proposing fixes. Not for diagnosing skill selection, session routing, or Superpowers itself (diagnosing-superpowers).",
  "diagnosing-superpowers":
    "Use when diagnosing why a Superpowers session or skill route went wrong, including missed skills, repeated work, or unexpected cost. Not for investigating code bugs or test failures (systematic-debugging).",
  "writing-plans":
    "Use when requirements or an approved design are ready to become a multi-step implementation plan. Not for open-ended requirements discovery (brainstorming), executing a plan (executing-plans), or independent subagent implementation (subagent-driven-development).",
  "executing-plans":
    "Use when executing an approved plan yourself in the current session, continuing through all tasks and phases without pausing. Not for writing a new plan (writing-plans) or delegating independent plan tasks to subagents (subagent-driven-development).",
  "subagent-driven-development":
    "Use when executing an approved plan through independent tasks assigned to fresh subagents, continuing through all tasks and phases without pausing. Not for inline plan execution (executing-plans) or dispatching unrelated independent tasks (dispatching-parallel-agents).",
  "dispatching-parallel-agents":
    "Use when two or more independent tasks can proceed without shared state or sequential dependencies. Not for sequential phases of one plan (subagent-driven-development) or inline execution (executing-plans).",
  "requesting-code-review":
    "Use when implementation is complete and another reviewer should assess the changes before merge or PR. Not for processing feedback already received (receiving-code-review) or running release gates (pre-publish-review).",
  "receiving-code-review":
    "Use when evaluating and acting on code-review feedback already received. Not for requesting a new review (requesting-code-review).",
  "verification-before-completion":
    "Use when about to claim work is complete, fixed, or passing, before a commit or PR. Not for running declared publication and release-readiness gates (pre-publish-review).",
}

async function loadDescriptionOverrides() {
  return import("../src/skills/description-overrides.js")
}

test("description override lookup is scoped to the host-neutral Superpowers ID", async () => {
  const { skillDescriptionOverride } = await loadDescriptionOverrides()

  for (const [id, description] of Object.entries(SUPERPOWERS_DESCRIPTIONS)) {
    assert.equal(skillDescriptionOverride({ source: "superpowers", id }), description, id)
    assert.equal(skillDescriptionOverride({ source: "omagents", id }), undefined, id)
  }
  assert.equal(
    skillDescriptionOverride({ source: "superpowers", id: "using-superpowers" }),
    undefined
  )
})

test("effective description replacement handles quoted, unquoted, and multiline YAML", async () => {
  const { applySkillDescriptionOverride } = await loadDescriptionOverrides()
  const cases = [
    {
      name: "quoted LF",
      source:
        '---\nname: brainstorming\ndescription: "old quoted"\nunknown: "keep me"\n---\n# Body\n',
      expected: `---\nname: brainstorming\n${BRAINSTORMING_DESCRIPTION_LINE}\nunknown: "keep me"\n---\n# Body\n`,
    },
    {
      name: "unquoted CRLF",
      source:
        "---\r\nname: brainstorming\r\ndescription: old unquoted\r\nunknown: keep me\r\n---\r\n# Body\r\n",
      expected: `---\r\nname: brainstorming\r\n${BRAINSTORMING_DESCRIPTION_LINE}\r\nunknown: keep me\r\n---\r\n# Body\r\n`,
    },
    {
      name: "multiline with an unknown multiline field",
      source:
        "---\nname: brainstorming\ndescription: >-\n  old first line\n  old second line\nunknown: |\n  keep first line\n  keep second line\n---\n# Body\n",
      expected: `---\nname: brainstorming\n${BRAINSTORMING_DESCRIPTION_LINE}\nunknown: |\n  keep first line\n  keep second line\n---\n# Body\n`,
    },
  ]

  for (const fixture of cases) {
    assert.equal(
      applySkillDescriptionOverride(fixture.source, {
        source: "superpowers",
        id: "brainstorming",
      }),
      fixture.expected,
      fixture.name
    )
  }
})

test("effective description replacement preserves the body and companion assets on every host", async (t) => {
  const { applySkillDescriptionOverride } = await loadDescriptionOverrides()
  const content = `---\nname: brainstorming\ndescription: old\nunknown: retained\n---\n# Fixture body\n\nCompanion: visual-companion.md\nScript: scripts/helper.js\n`
  const definition = {
    ...makeSkillFixture(t, "superpowers", content),
    id: "brainstorming",
    name: "brainstorming",
  }
  const companion = path.join(definition.directory, "visual-companion.md")
  const script = path.join(definition.directory, "scripts", "helper.js")
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.writeFileSync(companion, "companion bytes\n")
  fs.writeFileSync(script, "module.exports = 'script bytes'\n")
  const originalBody = parseSkillFrontmatter(content).body
  const effective = applySkillDescriptionOverride(content, definition)
  assert.equal(parseSkillFrontmatter(effective).body, originalBody)

  for (const host of SKILL_HOSTS) {
    const rendered = renderSkillForHost(definition, host)
    assert.equal(rendered.description, BRAINSTORMING_DESCRIPTION, host)
    assert.equal(rendered.frontmatter.description, BRAINSTORMING_DESCRIPTION, host)
    assert.equal(rendered.directory, definition.directory, host)
    assert.equal(rendered.body.slice(0, originalBody.length), originalBody, host)
    assert.equal(fs.readFileSync(companion, "utf8"), "companion bytes\n", host)
    assert.equal(fs.readFileSync(script, "utf8"), "module.exports = 'script bytes'\n", host)
  }
})

test("discovery and rendering expose one effective brainstorming document on every host", async () => {
  const { applySkillDescriptionOverride } = await loadDescriptionOverrides()
  const { getCorePaths } = await import("../src/paths.js")
  const upstreamDirectory = path.join(getCorePaths().superpowersDir, "skills", "brainstorming")
  const upstreamPath = path.join(upstreamDirectory, "SKILL.md")
  const upstream = fs.readFileSync(upstreamPath, "utf8")
  const effective = applySkillDescriptionOverride(upstream, {
    source: "superpowers",
    id: "brainstorming",
  })
  assert.equal(
    parseSkillFrontmatter(effective).body,
    parseSkillFrontmatter(upstream).body,
    "the effective transformation must not rewrite the upstream body"
  )
  const companion = fs.readFileSync(path.join(upstreamDirectory, "visual-companion.md"))
  const script = fs.readFileSync(path.join(upstreamDirectory, "scripts", "helper.js"))

  for (const host of SKILL_HOSTS) {
    const discovered = listSkillDefinitions({ host }).find(
      (definition) => definition.source === "superpowers" && definition.id === "brainstorming"
    )
    assert.ok(discovered, host)
    const rendered = renderSkillForHost(discovered, host)
    const parsed = parseSkillFrontmatter(rendered.content)
    assert.equal(discovered.name, "brainstorming", host)
    assert.equal(rendered.name, discovered.name, host)
    assert.equal(parsed.frontmatter.name, discovered.name, host)
    assert.equal(discovered.description, BRAINSTORMING_DESCRIPTION, host)
    assert.equal(rendered.description, discovered.description, host)
    assert.equal(parsed.frontmatter.description, discovered.description, host)
    assert.equal(discovered.directory, upstreamDirectory, host)
    assert.equal(rendered.directory, upstreamDirectory, host)
    assert.equal(rendered.path, upstreamPath, host)
    assert.deepEqual(
      fs.readFileSync(path.join(upstreamDirectory, "visual-companion.md")),
      companion,
      `${host} must retain the upstream companion resource`
    )
    assert.deepEqual(
      fs.readFileSync(path.join(upstreamDirectory, "scripts", "helper.js")),
      script,
      `${host} must retain the upstream script resource`
    )
  }
})

test("a missing description is not synthesized by the effective transformation", async (t) => {
  const { applySkillDescriptionOverride } = await loadDescriptionOverrides()
  const content = "---\nname: brainstorming\nunknown: retained\n---\n# Body\n"
  const definition = {
    ...makeSkillFixture(t, "superpowers", content),
    id: "brainstorming",
    name: "brainstorming",
  }

  assert.equal(applySkillDescriptionOverride(content, definition), content)
  const rendered = renderSkillForHost(definition, "pi")
  assert.equal(rendered.description, undefined)
  assert.equal(rendered.frontmatter.description, undefined)
})

test("Superpowers rendering flattens every docs root without changing similar path names", (t) => {
  const definition = makeSkillFixture(
    t,
    "superpowers",
    `---
name: fixture
---
Design: \`docs/superpowers/specs/example-design.md\`
Plan: \`docs/superpowers/plans/example.md\`
Review: \`docs/superpowers/reviews/example.md\`
Root: \`docs/superpowers\`
Keep: \`docs/superpowers-archive/example.md\` and \`notdocs/superpowers/example.md\`
`
  )

  const rendered = renderSkillForHost(definition, "codex")

  const expectedBody = `Design: \`docs/specs/example-design.md\`
Plan: \`docs/plans/example.md\`
Review: \`docs/reviews/example.md\`
Root: \`docs\`
Keep: \`docs/superpowers-archive/example.md\` and \`notdocs/superpowers/example.md\`
`
  // The flattened original comes first, untouched; the documentation-path
  // note is appended after it.
  assert.ok(rendered.body.startsWith(expectedBody))
  assert.match(rendered.body, /read-only history/)
})

test("Superpowers rendering leaves OmAgents documentation paths untouched", (t) => {
  const definition = makeSkillFixture(
    t,
    "omagents",
    "Keep the historical path `docs/superpowers/specs/example-design.md`.\n"
  )

  const rendered = renderSkillForHost(definition, "dsh")

  assert.equal(
    rendered.body,
    "Keep the historical path `docs/superpowers/specs/example-design.md`.\n"
  )
})

test("deep research exposes explicit search providers with host-native tool names", () => {
  const expectedTools = {
    "opencode-v1": [
      "websearch_web_search_exa",
      "webfetch",
      "keenable_search_web_pages",
      "keenable_fetch_page_content",
      "youdotcom_you-search",
      "youdotcom_you-extract",
    ],
    "opencode-v2": [
      "tools.websearch.web_search_exa",
      "webfetch",
      "tools.keenable.search_web_pages",
      "tools.keenable.fetch_page_content",
      "tools.youdotcom.you-search",
      "tools.youdotcom.you-extract",
    ],
    codex: [
      "web_search",
      "web_fetch",
      "mcp__keenable__search_web_pages",
      "mcp__keenable__fetch_page_content",
      "mcp__youdotcom__you-search",
      "mcp__youdotcom__you-extract",
    ],
    dsh: [
      "web_search",
      "web_fetch",
      "mcp__keenable__search_web_pages",
      "mcp__keenable__fetch_page_content",
      "mcp__youdotcom__you-search",
      "mcp__youdotcom__you-extract",
    ],
  }

  for (const [host, tools] of Object.entries(expectedTools)) {
    const definition = listSkillDefinitions({ host }).find(
      (entry) => entry.source === "omagents" && entry.id === "deep-research"
    )
    const content = renderSkillForHost(definition, host).content
    assert.match(content, /OMAGENTS_SEARCH_PROVIDER/, host)
    for (const tool of tools) {
      assert.ok(content.includes(`\`${tool}\``), `${host} must expose ${tool}`)
    }
  }
})

test("deep research renders auto provider guidance on every host", () => {
  const genericTools = {
    "opencode-v1": ["websearch_search", "websearch_fetch"],
    "opencode-v2": ["tools.websearch.search", "tools.websearch.fetch"],
    codex: ["mcp__websearch__search", "mcp__websearch__fetch"],
    dsh: ["mcp__websearch__search", "mcp__websearch__fetch"],
  }
  const privacyGuidance =
    "Automatic routing can disclose the same query, optional `objective`, or target URL to Exa, Keenable, and You.com as eligible provider attempts occur; You.com does not natively receive `objective`. Select an explicit provider when that disclosure is unacceptable."
  const loosePrivacyGuidance =
    "Fallback can send the same search or URL to Exa, Keenable, and You.com after eligible failures; select an explicit provider when that disclosure is unacceptable."
  const staleGuidance = [
    "`OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty), `exa`, or `keenable`.",
    "The Proxy calls Exa first and programmatically makes at most one Keenable attempt only after a fallback-eligible Exa failure:",
    "When both providers fail, the error identifies both with bounded, redacted failure categories.",
    "Fallback can send the same search or URL to Keenable after an eligible Exa failure; select an explicit provider when that disclosure is unacceptable.",
  ]
  const requiredGuidance = [
    "`auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty)",
    "local stdio `websearch` Search MCP Proxy",
    "`exa`, `keenable`, or `youcom`",
    "fallback-eligible",
    "zero search hits",
    "Exa → Keenable → You.com",
    "Keenable → You.com → Exa",
    "same Proxy process",
    "at most one attempt per eligible position",
    "Provider:",
    "Provider: exa|keenable|youcom",
    "Fallback:",
    "_meta.omagents.provider",
    "_meta.omagents.fallback",
    "_meta.omagents.fallbacks",
    "When all three providers fail",
    "Host-native web tools",
    "user-overridden `websearch`",
    "credential presence only",
    privacyGuidance,
  ]

  for (const [host, tools] of Object.entries(genericTools)) {
    const definition = listSkillDefinitions({ host }).find(
      (entry) => entry.source === "omagents" && entry.id === "deep-research"
    )
    const content = renderSkillForHost(definition, host).content
    const routeReference = fs.readFileSync(
      path.join(definition.directory, "references", "routes.md"),
      "utf8"
    )
    for (const stale of staleGuidance) {
      assert.ok(!content.includes(stale), `${host} deep research must not retain ${stale}`)
    }
    for (const required of requiredGuidance) {
      assert.ok(routeReference.includes(required), `${host} deep research must explain ${required}`)
    }
    assert.ok(
      !routeReference.includes(loosePrivacyGuidance),
      `${host} deep research must not describe Exa as a fallback destination`
    )
    for (const tool of tools) {
      assert.ok(content.includes(`\`${tool}\``), `${host} deep research must expose ${tool}`)
    }
    assert.match(routeReference, /authentication/i, host)
    assert.match(routeReference, /invalid-parameter/i, host)
    assert.match(routeReference, /caller cancellation/i, host)
    assert.match(routeReference, /never print API key values or authorization headers/i, host)
    assert.match(routeReference, /bounded, redacted/i, host)
    assert.doesNotMatch(content, /selects `exa` \(the default\)/i, host)
  }
})

test("generic Proxy tool names render as Code Mode names for OpenCode 2.x and MCP names for Codex and DSH", (t) => {
  const source = "Search: `websearch_search`\nFetch: `websearch_fetch`\n"
  const definition = makeSkillFixture(t, "omagents", source)
  const expected = {
    "opencode-v1": source,
    "opencode-v2": "Search: `tools.websearch.search`\nFetch: `tools.websearch.fetch`\n",
    codex: "Search: `mcp__websearch__search`\nFetch: `mcp__websearch__fetch`\n",
    dsh: "Search: `mcp__websearch__search`\nFetch: `mcp__websearch__fetch`\n",
  }

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    assert.equal(renderSkillForHost(definition, host).body, expected[host], host)
  }
})

test("direct You.com tool names render as Code Mode names for OpenCode 2.x and MCP names for Codex and DSH", (t) => {
  const source = "Search: `youdotcom_you-search`\nFetch: `youdotcom_you-extract`\n"
  const definition = makeSkillFixture(t, "omagents", source)
  const expected = {
    "opencode-v1": source,
    "opencode-v2": "Search: `tools.youdotcom.you-search`\nFetch: `tools.youdotcom.you-extract`\n",
    codex: "Search: `mcp__youdotcom__you-search`\nFetch: `mcp__youdotcom__you-extract`\n",
    dsh: "Search: `mcp__youdotcom__you-search`\nFetch: `mcp__youdotcom__you-extract`\n",
  }

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    assert.equal(renderSkillForHost(definition, host).body, expected[host], host)
  }
})

test("all Core hosts render the current Superpowers design and plan paths beneath docs", () => {
  const definitions = listSkillDefinitions({ host: "codex" })
  const brainstorming = definitions.find(
    (definition) => definition.source === "superpowers" && definition.id === "brainstorming"
  )
  const writingPlans = definitions.find(
    (definition) => definition.source === "superpowers" && definition.id === "writing-plans"
  )
  const requestingCodeReview = definitions.find(
    (definition) =>
      definition.source === "superpowers" && definition.id === "requesting-code-review"
  )
  assert.ok(brainstorming)
  assert.ok(writingPlans)
  assert.ok(requestingCodeReview)

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    const design = renderSkillForHost(brainstorming, host).content
    const plan = renderSkillForHost(writingPlans, host).content
    const review = renderSkillForHost(requestingCodeReview, host).content
    assert.match(design, /docs\/specs\//, host)
    assert.match(plan, /docs\/plans\//, host)
    // requesting-code-review's example references a plan path too, so the
    // flattening must reach every Superpowers skill that names one.
    assert.match(review, /docs\/plans\/deployment-plan\.md/, host)
    assert.doesNotMatch(design, /docs\/superpowers(?:\/|`)/, host)
    assert.doesNotMatch(plan, /docs\/superpowers(?:\/|`)/, host)
    assert.doesNotMatch(review, /docs\/superpowers(?:\/|`)/, host)
  }
})

test("no Superpowers skill retains a docs/superpowers root in any rendered host", () => {
  // Upstream can add a docs/superpowers reference in any skill (7.0.2 carries
  // them in brainstorming, writing-plans, and requesting-code-review), so sweep
  // the whole rendered catalog instead of pinning individual skills.
  const definitions = listSkillDefinitions({ host: "codex" }).filter(
    (definition) => definition.source === "superpowers"
  )
  assert.ok(definitions.length > 0, "Superpowers skills must be discoverable")

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    for (const definition of definitions) {
      const content = renderSkillForHost(definition, host).content
      assert.doesNotMatch(
        content,
        /(?<![\w-])docs\/superpowers(?![\w-])/,
        `${host}/${definition.id}: docs/superpowers root survived rendering`
      )
    }
  }
})

test("every rendered Superpowers skill carries the legacy documentation-tree rule", () => {
  // A project with a pre-flattening Superpowers documentation tree must not
  // lure the model into writing new documents there (observed in the wild:
  // a fresh design doc landed in the legacy tree because it looked like the
  // repo's convention). Rendered content is the only delivery channel for
  // OpenCode V2, Codex, and DSH, so the rule must ride along with every
  // Superpowers skill on every host.
  const definitions = listSkillDefinitions({ host: "codex" }).filter(
    (definition) => definition.source === "superpowers"
  )
  assert.ok(definitions.length > 0, "Superpowers skills must be discoverable")

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    for (const definition of definitions) {
      const rendered = renderSkillForHost(definition, host)
      assert.match(
        rendered.content,
        /read-only history/,
        `${host}/${definition.id}: legacy-tree rule missing from content`
      )
      assert.match(
        rendered.body,
        /read-only history/,
        `${host}/${definition.id}: legacy-tree rule missing from body`
      )
      // The note must not reintroduce the legacy root literal that the
      // no-residual-root sweep above forbids.
      assert.doesNotMatch(
        rendered.content,
        /(?<![\w-])docs\/superpowers(?![\w-])/,
        `${host}/${definition.id}: note reintroduced the legacy root`
      )
    }
  }
})

test("OmAgents skills do not carry the Superpowers documentation note", () => {
  const definitions = listSkillDefinitions({ host: "codex" }).filter(
    (definition) => definition.source === "omagents"
  )
  assert.ok(definitions.length > 0, "OmAgents skills must be discoverable")

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    for (const definition of definitions) {
      const content = renderSkillForHost(definition, host).content
      assert.doesNotMatch(
        content,
        /read-only history/,
        `${host}/${definition.id}: Superpowers note leaked into an OmAgents skill`
      )
    }
  }
})

test("the V1 documentation preference states the legacy-tree rule", () => {
  // The OpenCode V1 adapter reads upstream skill files directly, so its
  // system-prompt preference is the only delivery channel on that host.
  assert.match(SUPERPOWERS_DOCS_PATH_PREFERENCE, /read-only history/)
  assert.match(SUPERPOWERS_DOCS_PATH_PREFERENCE, /docs\/superpowers/)
})

test("pi is an explicit fifth host with Pi-native MCP spellings", () => {
  assert.deepEqual([...SKILL_HOSTS], ["opencode-v1", "opencode-v2", "codex", "dsh", "pi"])
  const definition = listSkillDefinitions({ host: "pi" }).find(
    (entry) => entry.source === "omagents" && entry.id === "deep-research"
  )
  assert.ok(definition, "pi discovery must include deep-research")
  const rendered = renderSkillForHost(definition, "pi")
  assert.equal(rendered.host, "pi")
  assert.match(rendered.content, /mcp__websearch__search/)
  assert.match(rendered.content, /mcp__github__search_code/)
  assert.doesNotMatch(rendered.content, /tools\.websearch\.search/)
  assert.doesNotMatch(rendered.content, /subagent\([^\n)]*background\s*:/i)
})

test("generic Proxy tool names render as Pi MCP names for the pi host", (t) => {
  const source = "Search: `websearch_search`\nFetch: `websearch_fetch`\n"
  const definition = makeSkillFixture(t, "omagents", source)

  assert.equal(
    renderSkillForHost(definition, "pi").body,
    "Search: `mcp__websearch__search`\nFetch: `mcp__websearch__fetch`\n"
  )
})

test("pi rendering resolves packaged scripts and the Python base to absolute paths", () => {
  const definition = listSkillDefinitions({ host: "pi" }).find(
    (entry) => entry.source === "omagents" && entry.id === "refactor"
  )
  assert.ok(definition, "pi discovery must include refactor")
  const content = renderSkillForHost(definition, "pi").content
  const loopEngine = path.resolve(
    definition.directory,
    "..",
    "_shared",
    "scripts",
    "loop_engine.py"
  )
  assert.ok(content.includes(loopEngine), "pi must resolve loop_engine.py absolutely")
  assert.doesNotMatch(content, /(?<![\w/\\.-])loop_engine\.py\s/)
  assert.ok(content.includes(path.join("skills", "_shared")), "pi must resolve the Core root")
})

test("pi material workflows use native background subagents instead of OpenCode Task", () => {
  const ids = ["deep-research", "hyperplan"]
  for (const id of ids) {
    const definition = listSkillDefinitions({ host: "pi" }).find((skill) => skill.id === id)
    assert.ok(definition, `pi discovery must include ${id}`)
    assert.equal(definition.path, path.join(definition.directory, "SKILL.pi.md"), id)
  }

  const render = (id) =>
    renderSkillForHost(
      listSkillDefinitions({ host: "pi" }).find((skill) => skill.id === id),
      "pi"
    ).content

  const research = render("deep-research")
  assert.match(research, /Pi Deep Research/)
  assert.match(research, /mcp__websearch__search/)
  assert.doesNotMatch(research, /\bTask\b/)
  assert.doesNotMatch(research, /tools\.websearch\./)

  const hyperplan = render("hyperplan")
  assert.match(hyperplan, /cancel_task/)
  assert.doesNotMatch(hyperplan, /DSH/)
})

test("effective-description lint accepts exact grammar and UTF-16 length boundaries", () => {
  const accepted = [
    "Use when a document needs structural editing.",
    "Use for behavior-preserving structural changes.",
    "Use only when the routing policy was explicitly requested.",
    "Diagnose a missed skill. Trigger: repeated work or unexpected cost.",
  ]
  for (const description of accepted) {
    assert.deepEqual(effectiveDescriptionProblems(description), [], description)
  }

  const ascii320 = `Use when ${"x".repeat(311)}`
  const ascii321 = `Use when ${"x".repeat(312)}`
  const astral320 = `Use when ${"😀".repeat(155)}x`
  const astral321 = `Use when ${"😀".repeat(155)}xx`
  assert.equal(ascii320.length, 320)
  assert.equal(ascii321.length, 321)
  assert.equal(astral320.length, 320)
  assert.equal(astral321.length, 321)
  assert.deepEqual(effectiveDescriptionProblems(ascii320), [])
  assert.deepEqual(effectiveDescriptionProblems(astral320), [])
  assert.deepEqual(effectiveDescriptionProblems(ascii321), [
    "exceeds 320 JavaScript UTF-16 code units",
  ])
  assert.deepEqual(effectiveDescriptionProblems(astral321), [
    "exceeds 320 JavaScript UTF-16 code units",
  ])
})

test("effective-description lint rejects missing and lookalike trigger grammar", () => {
  const rejected = [
    undefined,
    "",
    "use when lowercase starts are not the contract.",
    "Please Use when the prefix is not anchored.",
    "Use whenever the word continues beyond the required boundary.",
    "Use only for an undeclared verb phrase.",
    "Diagnose a failure. trigger: lowercase is not the declared fallback.",
    "Diagnose a failure. Triggered is not a standalone token.",
  ]
  for (const description of rejected) {
    assert.deepEqual(
      effectiveDescriptionProblems(description),
      ["missing required Use/Trigger grammar"],
      String(description)
    )
  }
})

test("all 31 effective descriptions satisfy the lint on every host", () => {
  for (const host of SKILL_HOSTS) {
    const definitions = listSkillDefinitions({ host })
    assert.deepEqual(
      definitions.map((definition) => `${definition.source}:${definition.id}`).sort(),
      EXPECTED_CATALOG_IDS,
      host
    )

    for (const definition of definitions) {
      const identity = `${host}/${definition.source}:${definition.id}`
      assert.deepEqual(
        effectiveDescriptionProblems(definition.description),
        [],
        `${identity} discovery description`
      )
      const rendered = renderSkillForHost(definition, host)
      const parsed = parseSkillFrontmatter(rendered.content)
      assert.equal(rendered.name, definition.name, `${identity} rendered name`)
      assert.equal(parsed.frontmatter.name, definition.name, `${identity} frontmatter name`)
      assert.equal(rendered.description, definition.description, `${identity} rendered metadata`)
      assert.equal(
        rendered.frontmatter.description,
        definition.description,
        `${identity} returned frontmatter`
      )
      assert.equal(
        parsed.frontmatter.description,
        definition.description,
        `${identity} reparsed frontmatter`
      )
    }
  }
})

test("fixed Not for relationships survive effective discovery on every host", () => {
  for (const host of SKILL_HOSTS) {
    const definitions = listSkillDefinitions({ host })
    const declaredIdentities = definitions
      .filter((definition) => definition.description.includes("Not for "))
      .map((definition) => `${definition.source}:${definition.id}`)
      .sort()
    assert.deepEqual(
      Object.keys(FIXED_NOT_FOR_REFERENCES).sort(),
      declaredIdentities,
      `${host} fixed Not for map must cover every declared relationship`
    )
    for (const [identity, references] of Object.entries(FIXED_NOT_FOR_REFERENCES)) {
      const [source, id] = identity.split(":")
      const definition = definitions.find((entry) => entry.source === source && entry.id === id)
      assert.ok(definition, `${host}/${identity} must be discoverable`)
      const boundaryIndex = definition.description.indexOf("Not for ")
      assert.ok(boundaryIndex >= 0, `${host}/${identity} must declare a Not for boundary`)
      const boundary = definition.description.slice(boundaryIndex)
      for (const reference of references) {
        assert.ok(
          boundary.includes(reference),
          `${host}/${identity} must exclude ${reference} through its Not for boundary`
        )
      }
    }
  }
})

test("Core and upstream skill resources contain no locale-suffixed documents or catalog variants", async () => {
  const { getCorePaths } = await import("../src/paths.js")
  const paths = getCorePaths()
  const roots = {
    omagents: paths.skillsDir,
    superpowers: path.join(paths.superpowersDir, "skills"),
    overrides: path.join(paths.root, "skill-overrides"),
  }
  for (const [source, root] of Object.entries(roots)) {
    for (const fileName of collectSkillDocumentNames(root)) {
      assert.equal(
        localeSkillDocumentSuffix(fileName),
        undefined,
        `${source} contains locale-suffixed skill document ${fileName}`
      )
    }
  }

  for (const source of ["omagents", "superpowers"]) {
    const expectedDirectories = EXPECTED_CATALOG_IDS.filter((identity) =>
      identity.startsWith(`${source}:`)
    ).map((identity) => identity.slice(source.length + 1))
    if (source === "omagents") expectedDirectories.push("_shared")
    assert.deepEqual(
      fs
        .readdirSync(roots[source], { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(),
      expectedDirectories.sort(),
      `${source} catalog directories`
    )
  }

  for (const fileName of [
    "SKILL.zh-cn.md",
    "SKILL.ja.md",
    "SKILL.en_US.md",
    "SKILL.pt-BR.md",
    "SKILL.english.md",
    "SKILL.chinese.md",
    "SKILL.spanish.md",
    "SKILL.german.md",
    "SKILL.arbitrary.md",
  ]) {
    assert.ok(localeSkillDocumentSuffix(fileName), `${fileName} must be rejected`)
  }
  for (const fileName of [
    "SKILL.md",
    "SKILL.opencode-v1.md",
    "SKILL.opencode-v2.md",
    "SKILL.codex.md",
    "SKILL.dsh.md",
    "SKILL.pi.md",
  ]) {
    assert.equal(localeSkillDocumentSuffix(fileName), undefined, `${fileName} must remain valid`)
  }
})

test("listSkillDefinitions isolates one unreadable skill when onError is supplied", (t) => {
  const refactor = listSkillDefinitions({ host: "dsh" }).find((skill) => skill.name === "refactor")
  assert.ok(refactor)
  const original = fs.readFileSync
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (file === refactor.path) throw new Error("unreadable refactor skill")
    return original.call(this, file, ...args)
  })
  const failures = []
  const definitions = listSkillDefinitions({
    host: "dsh",
    onError(error, name) {
      failures.push({ error, name })
    },
  })
  assert.equal(definitions.length, 30)
  assert.equal(
    definitions.some((skill) => skill.name === "refactor"),
    false
  )
  assert.equal(failures.length, 1)
  assert.equal(failures[0].name, "refactor")
  assert.match(failures[0].error.message, /unreadable refactor skill/)
})
