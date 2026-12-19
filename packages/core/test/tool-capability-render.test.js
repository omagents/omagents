import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { getCorePaths } from "../src/paths.js"
import { listSkillDefinitions } from "../src/skills/catalog.js"
import { quoteShellPath, renderSkillForHost, selectSkillPath } from "../src/skills/render.js"
import { AGENT_VENV, getVenvPython } from "../hooks/python-env.js"

const RENDERED_HOSTS = ["opencode-v2", "codex", "dsh", "pi"]
const ALL_HOSTS = ["opencode-v1", ...RENDERED_HOSTS]
const PACKAGED_SCRIPT = /(?<![\w/.-])(?:\.\.\/[a-z0-9-]+\/scripts\/|scripts\/)[a-z0-9_.-]+/g

function definitionFor(host, id) {
  const definition = listSkillDefinitions({ host }).find((entry) => entry.id === id)
  assert.ok(definition, `missing ${id} for ${host}`)
  return definition
}

test("the Core controller override is selected on every host without displacing host overrides", (t) => {
  const override = path.join(
    getCorePaths().root,
    "skill-overrides",
    "using-superpowers",
    "SKILL.md"
  )
  assert.ok(
    fs.existsSync(override),
    "the concurrently supplied controller override must be packaged"
  )
  for (const host of ALL_HOSTS) {
    const rendered = renderSkillForHost(definitionFor(host, "using-superpowers"), host)
    assert.equal(rendered.path, override, host)
    assert.match(rendered.content, /Act directly on clear, bounded tasks/, host)
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-controller-selection-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "using-superpowers")
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, "SKILL.md"), "upstream")
  fs.writeFileSync(path.join(directory, "SKILL.dsh.md"), "host override")
  assert.equal(selectSkillPath(directory, "dsh"), path.join(directory, "SKILL.dsh.md"))
  assert.equal(selectSkillPath(directory, "codex"), override)
})

test("Core, Python, and real packaged resources render absolutely on every rendered host", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-render-resources-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "packages", "core", "skills", "fixture")
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true })
  fs.mkdirSync(path.join(root, "packages", "core", "hooks"), { recursive: true })
  fs.writeFileSync(path.join(directory, "scripts", "fetch_page.py"), "# fixture\n")
  fs.writeFileSync(path.join(root, "packages", "core", "hooks", "base-venv.js"), "")
  const skillPath = path.join(directory, "SKILL.md")
  fs.writeFileSync(
    skillPath,
    "---\nname: fixture\n---\n" +
      "node <omagents-core>/hooks/base-venv.js run -- -c 'pass'\n" +
      "<python> scripts/fetch_page.py <URL>\n" +
      "<python> <skill-dir>/scripts/fetch_page.py <URL>\n" +
      "Base: <base-venv>\n"
  )
  const definition = { id: "fixture", name: "fixture", source: "omagents", directory }
  const python = getVenvPython(AGENT_VENV)
  const script = path.join(directory, "scripts", "fetch_page.py")
  const baseCli = path.join(root, "packages", "core", "hooks", "base-venv.js")

  for (const host of RENDERED_HOSTS) {
    const content = renderSkillForHost(definition, host).content
    assert.ok(content.includes(`node ${quoteShellPath(baseCli)} run`), host)
    assert.ok(content.includes(`${quoteShellPath(python)} ${quoteShellPath(script)} <URL>`), host)
    assert.ok(content.includes(`Base: ${quoteShellPath(AGENT_VENV)}`), host)
    assert.doesNotMatch(content, /<omagents-core>|<skill-dir>|<python>|<base-venv>/, host)
    assert.doesNotMatch(content, /\bpython3?\s+(?:\.\/)?scripts\//, host)
  }
})

test("interpolated command paths are shell-quoted without rewriting prose or absolute commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents render ;$()-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "packages", "core", "skills", "fixture")
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true })
  fs.mkdirSync(path.join(root, "packages", "core", "hooks"), { recursive: true })
  fs.writeFileSync(path.join(directory, "scripts", "fetch_page.py"), "# fixture\n")
  fs.writeFileSync(path.join(root, "packages", "core", "hooks", "base-venv.js"), "")
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: fixture\n---\n" +
      "node \"<omagents-core>/hooks/base-venv.js\" run -- -c 'pass'\n" +
      "<python> scripts/fetch_page.py <URL>\n" +
      "python3 scripts/fetch_page.py <URL>\n" +
      '<python> "<skill-dir>/scripts/fetch_page.py" <URL>\n' +
      "Explanation: scripts/fetch_page.py is the packaged helper.\n" +
      "Already absolute: node /opt/existing/tool.js --help\n" +
      "Base: <base-venv>\n"
  )
  const definition = { id: "fixture", name: "fixture", source: "omagents", directory }
  const python = getVenvPython(AGENT_VENV)
  const script = path.join(directory, "scripts", "fetch_page.py")
  const baseCli = path.join(root, "packages", "core", "hooks", "base-venv.js")
  const quotedScript = quoteShellPath(script)
  const quotedBaseCli = quoteShellPath(baseCli)
  const quotedPython = quoteShellPath(python)

  for (const host of RENDERED_HOSTS) {
    const content = renderSkillForHost(definition, host).content
    assert.ok(content.includes(`node ${quotedBaseCli} run -- -c 'pass'`), host)
    assert.equal(content.split(`${quotedPython} ${quotedScript} <URL>`).length - 1, 3, host)
    assert.ok(content.includes("Explanation: scripts/fetch_page.py is the packaged helper."), host)
    assert.ok(content.includes("Already absolute: node /opt/existing/tool.js --help"), host)
    assert.doesNotMatch(content, /"'\//, `${host} must not nest quote styles`)
  }
})

test("quoted packaged script tokens are replaced exactly once in command positions", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents render ;$()-O'Brien-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "packages", "core", "skills", "fixture")
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true })
  fs.writeFileSync(path.join(directory, "scripts", "fetch_page.py"), "# fixture\n")
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: fixture\n---\n" +
      "```bash\n" +
      "python3 'scripts/fetch_page.py' <URL>\n" +
      'python3 "scripts/fetch_page.py" <URL>\n' +
      "'scripts/fetch_page.py' <URL>\n" +
      '"scripts/fetch_page.py" <URL>\n' +
      "node /opt/existing/scripts/fetch_page.py --help\n" +
      "/opt/existing/scripts/fetch_page.py --help\n" +
      "node C:\\existing\\scripts/fetch_page.py --help\n" +
      "```\n"
  )
  const definition = { id: "fixture", name: "fixture", source: "omagents", directory }
  const python = getVenvPython(AGENT_VENV)
  const script = path.join(directory, "scripts", "fetch_page.py")
  const quotedPython = quoteShellPath(python)
  const quotedScript = quoteShellPath(script)

  for (const host of RENDERED_HOSTS) {
    const content = renderSkillForHost(definition, host).content
    assert.equal(content.split(`${quotedPython} ${quotedScript} <URL>`).length - 1, 2, host)
    assert.equal(content.split(`${quotedScript} <URL>`).length - 1, 4, host)
    assert.ok(content.includes("node /opt/existing/scripts/fetch_page.py --help"), host)
    assert.ok(content.includes("/opt/existing/scripts/fetch_page.py --help"), host)
    assert.ok(content.includes("node C:\\existing\\scripts/fetch_page.py --help"), host)
    assert.doesNotMatch(content, /python3?\s+["']?(?:\.\/)?scripts\//, host)
    assert.doesNotMatch(content, /["'](?:\.\/)?scripts\/fetch_page\.py["']/, host)
  }
})

test("packaged script rewriting ignores negated prose but keeps real inline and fenced commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-command-positions-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "packages", "core", "skills", "fixture")
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true })
  fs.writeFileSync(path.join(directory, "scripts", "fetch_page.py"), "# fixture\n")
  const negated = [
    "Do not run scripts/fetch_page.py as prose.",
    "Do not run 'scripts/fetch_page.py' as prose.",
    'Do not run "scripts/fetch_page.py" as prose.',
    "Do not run `scripts/fetch_page.py` as prose.",
    "Never execute `python3 scripts/fetch_page.py` as prose.",
  ]
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: fixture\n---\n" +
      negated.join("\n") +
      "\nRun `scripts/fetch_page.py <URL>` by its absolute path.\n" +
      "Use `python3 'scripts/fetch_page.py' <URL>` for extraction.\n" +
      "```bash\n" +
      'python3 "scripts/fetch_page.py" <URL>\n' +
      "'scripts/fetch_page.py' <URL>\n" +
      "```\n"
  )
  const definition = { id: "fixture", name: "fixture", source: "omagents", directory }
  const python = quoteShellPath(getVenvPython(AGENT_VENV))
  const script = quoteShellPath(path.join(directory, "scripts", "fetch_page.py"))

  for (const host of RENDERED_HOSTS) {
    const content = renderSkillForHost(definition, host).content
    for (const line of negated) assert.ok(content.includes(line), `${host}: ${line}`)
    assert.ok(content.includes(`Run \`${script} <URL>\` by its absolute path.`), host)
    assert.ok(content.includes(`Use \`${python} ${script} <URL>\` for extraction.`), host)
    assert.ok(content.includes(`${python} ${script} <URL>\n${script} <URL>`), host)
  }
})

test("shell path quoting covers POSIX metacharacters and Windows PowerShell paths", () => {
  assert.equal(typeof quoteShellPath, "function")
  assert.equal(quoteShellPath("/opt/omagents/bin/python", "linux"), "/opt/omagents/bin/python")
  assert.equal(quoteShellPath("/tmp/a $(id);'b/python", "linux"), "'/tmp/a $(id);'\\''b/python'")
  assert.equal(
    quoteShellPath(String.raw`C:\Users\A B\.venvs\omagents\Scripts\python.exe`, "win32"),
    String.raw`'C:\Users\A B\.venvs\omagents\Scripts\python.exe'`
  )
  assert.equal(
    quoteShellPath(String.raw`C:\Users\O'Brien\Scripts\python.exe`, "win32"),
    String.raw`'C:\Users\O''Brien\Scripts\python.exe'`
  )
  assert.equal(
    quoteShellPath(String.raw`C:\Users\$user%temp%\A&B\python.exe`, "win32"),
    String.raw`'C:\Users\$user%temp%\A&B\python.exe'`
  )
  assert.equal(
    quoteShellPath(String.raw`C:\tools\python.exe`, "win32"),
    String.raw`C:\tools\python.exe`
  )
  assert.equal(
    quoteShellPath(String.raw`C:\tools,a\python.exe`, "win32"),
    String.raw`'C:\tools,a\python.exe'`
  )
})

test("the full rendered catalog has no Core/Python placeholders or cwd-relative real resources", () => {
  for (const host of RENDERED_HOSTS) {
    for (const definition of listSkillDefinitions({ host })) {
      const rendered = renderSkillForHost(definition, host)
      assert.doesNotMatch(
        rendered.content,
        /<omagents-core>|<skill-dir>|<python>|<base-venv>/,
        `${host}/${definition.id}`
      )
      assert.doesNotMatch(
        rendered.content,
        /(?<![\w/\\.-])(?:loop_engine|deep_research|pre_research)\.py\s/,
        `${host}/${definition.id} retains a bare research/loop invocation`
      )
      assert.doesNotMatch(
        rendered.content,
        /(?<![\w/])packages\/core\//,
        `${host}/${definition.id} retains a source-checkout-relative Core path`
      )
      for (const match of rendered.content.matchAll(PACKAGED_SCRIPT)) {
        const candidate = path.resolve(path.dirname(rendered.path), match[0])
        assert.ok(
          !fs.existsSync(candidate),
          `${host}/${definition.id} retains cwd-relative packaged resource ${match[0]}`
        )
      }
    }
  }
})

test("the shared lsp tool keeps its native name except on Codex's MCP transport", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-render-lsp-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const directory = path.join(root, "lsp-fixture")
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    "---\nname: lsp-fixture\n---\nUse `lsp` for semantic navigation; grep stays text search.\n"
  )
  const definition = { id: "lsp-fixture", name: "lsp-fixture", source: "omagents", directory }
  for (const host of ["opencode-v2", "dsh", "pi"]) {
    assert.match(renderSkillForHost(definition, host).content, /Use `lsp` for semantic navigation/)
  }
  assert.match(
    renderSkillForHost(definition, "codex").content,
    /Use `mcp__lsp__lsp` for semantic navigation/
  )
})

test("host-specific full overrides keep their native content and receive absolute resources", () => {
  const codexDefinition = definitionFor("codex", "hyperplan")
  const codex = renderSkillForHost(codexDefinition, "codex")
  assert.equal(codex.path, path.join(codexDefinition.directory, "SKILL.codex.md"))
  assert.match(codex.content, /Codex-native|native `spawn_agent`/)

  for (const host of ["dsh", "pi"]) {
    const definition = definitionFor(host, "deep-research")
    const rendered = renderSkillForHost(definition, host)
    assert.equal(rendered.path, path.join(definition.directory, `SKILL.${host}.md`), host)
    assert.ok(
      rendered.content.includes(path.join(definition.directory, "scripts", "deep_research.py")),
      `${host} override must contain the absolute research CLI`
    )
  }
})
