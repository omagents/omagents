import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  listSkillDefinitions,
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
    for (const stale of staleGuidance) {
      assert.ok(!content.includes(stale), `${host} deep research must not retain ${stale}`)
    }
    for (const required of requiredGuidance) {
      assert.ok(content.includes(required), `${host} deep research must explain ${required}`)
    }
    assert.ok(
      !content.includes(loosePrivacyGuidance),
      `${host} deep research must not describe Exa as a fallback destination`
    )
    for (const tool of tools) {
      assert.ok(content.includes(`\`${tool}\``), `${host} deep research must expose ${tool}`)
    }
    assert.match(content, /authentication/i, host)
    assert.match(content, /invalid-parameter/i, host)
    assert.match(content, /caller cancellation/i, host)
    assert.match(content, /never print API key values or authorization headers/i, host)
    assert.match(content, /bounded, redacted/i, host)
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

test("doctor renders auto provider guidance on every host", () => {
  const genericTools = {
    "opencode-v1": ["websearch_search", "websearch_fetch"],
    "opencode-v2": ["tools.websearch.search", "tools.websearch.fetch"],
    codex: ["mcp__websearch__search", "mcp__websearch__fetch"],
    dsh: ["mcp__websearch__search", "mcp__websearch__fetch"],
  }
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
  ]
  const staleGuidance = [
    "`OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty), `exa`, or `keenable`.",
    "The Proxy calls Exa first and programmatically makes at most one Keenable attempt only after a fallback-eligible Exa failure:",
    "When both providers fail, the error identifies both with bounded, redacted categories.",
  ]

  for (const [host, tools] of Object.entries(genericTools)) {
    const definition = listSkillDefinitions({ host }).find(
      (entry) => entry.source === "omagents" && entry.id === "doctor"
    )
    const content = renderSkillForHost(definition, host).content
    for (const stale of staleGuidance) {
      assert.ok(!content.includes(stale), `${host} doctor must not retain ${stale}`)
    }
    for (const required of requiredGuidance) {
      assert.ok(content.includes(required), `${host} doctor must explain ${required}`)
    }
    for (const tool of tools) {
      assert.ok(content.includes(`\`${tool}\``), `${host} doctor must expose ${tool}`)
    }
    assert.match(content, /authentication/i, host)
    assert.match(content, /invalid-parameter/i, host)
    assert.match(content, /caller cancellation/i, host)
    assert.match(content, /never print API key values or authorization headers/i, host)
    assert.match(content, /bounded, redacted/i, host)
    assert.doesNotMatch(content, /selects `exa` \(the default\)/i, host)
  }
})

test("doctor checks configured routes, runtime providers, and keyed/keyless endpoints on every host", () => {
  const staleGuidance = [
    "`OMAGENTS_SEARCH_PROVIDER` selects `auto` (the default when `OMAGENTS_SEARCH_PROVIDER` is unset or empty), `exa`, or `keenable`.",
    "Use the actual response's prepended `Provider: exa|keenable` and optional `Fallback: exa failed (<code>)` lines, or `_meta.omagents.provider` and `_meta.omagents.fallback`, as runtime provider/fallback evidence rather than configuration inference.",
  ]

  for (const host of ["opencode-v1", "opencode-v2", "codex", "dsh"]) {
    const definition = listSkillDefinitions({ host }).find(
      (entry) => entry.source === "omagents" && entry.id === "doctor"
    )
    const content = renderSkillForHost(definition, host).content
    for (const stale of staleGuidance) {
      assert.ok(!content.includes(stale), `${host} doctor must not retain ${stale}`)
    }
    for (const required of [
      "OMAGENTS_SEARCH_PROVIDER",
      "`exa`, `keenable`, or `youcom`",
      "KEENABLE_API_KEY",
      "https://api.keenable.ai/mcp",
      "https://api.keenable.ai/mcp-public",
      "X-API-Key",
      "`youdotcom` with explicit You.com",
      "YDC_API_KEY",
      "https://api.you.com/mcp",
      "https://api.you.com/mcp/free",
      "Authorization: Bearer",
      "configured route",
      "runtime provider evidence",
      "ordered two-fallback history",
    ]) {
      assert.ok(content.includes(required), `${host} doctor must check ${required}`)
    }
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
  const ids = ["parallel-execution", "deep-research", "hyperplan", "doctor", "lsp-guide"]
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

  const parallel = render("parallel-execution")
  assert.match(parallel, /parallel_status/)
  assert.match(parallel, /cancel_task/)
  assert.match(parallel, /\/ps/)
  assert.match(parallel, /background/i)
  assert.doesNotMatch(parallel, /\bTask\b/)
  assert.doesNotMatch(parallel, /background:\s*true/)

  const research = render("deep-research")
  assert.match(research, /Pi Deep Research/)
  assert.match(research, /mcp__websearch__search/)
  assert.doesNotMatch(research, /\bTask\b/)
  assert.doesNotMatch(research, /tools\.websearch\./)

  const hyperplan = render("hyperplan")
  assert.match(hyperplan, /cancel_task/)
  assert.doesNotMatch(hyperplan, /DSH/)

  const doctor = render("doctor")
  assert.match(doctor, /pi --version/)
  assert.match(doctor, /pi mcp list/)
  assert.doesNotMatch(doctor, /DSH/)

  const lsp = render("lsp-guide")
  assert.match(lsp, /no native LSP/i)
  assert.match(lsp, /grep/)
  assert.match(lsp, /find/)
  assert.doesNotMatch(lsp, /glob/)
})

test("listSkillDefinitions isolates one unreadable skill when onError is supplied", (t) => {
  const doctor = listSkillDefinitions({ host: "dsh" }).find((skill) => skill.name === "doctor")
  assert.ok(doctor)
  const original = fs.readFileSync
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (file === doctor.path) throw new Error("unreadable doctor skill")
    return original.call(this, file, ...args)
  })
  const failures = []
  const definitions = listSkillDefinitions({
    host: "dsh",
    onError(error, name) {
      failures.push({ error, name })
    },
  })
  assert.equal(definitions.length, 33)
  assert.equal(
    definitions.some((skill) => skill.name === "doctor"),
    false
  )
  assert.equal(failures.length, 1)
  assert.equal(failures[0].name, "doctor")
  assert.match(failures[0].error.message, /unreadable doctor skill/)
})
