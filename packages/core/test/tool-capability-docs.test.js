import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

const SKILLS = path.resolve(import.meta.dirname, "..", "skills")
const read = (skill, file = "SKILL.md") => fs.readFileSync(path.join(SKILLS, skill, file), "utf8")

test("agents Python documentation selects environments and never reconstructs a venv", () => {
  const content = read("agents-python-tools")
  assert.match(content, /base-venv\.js ensure/)
  assert.match(content, /base-venv\.js pip -- install/)
  assert.match(content, /project-venv\.js pip/)
  assert.match(content, /OMAGENTS_PROJECT_ONLY=1/)
  assert.match(content, /Do not run pip directly/)
  assert.match(content, /on[- ]demand/)
  assert.doesNotMatch(content, /python3?\s+-m\s+venv/)
  assert.doesNotMatch(content.split("---")[1], /openpyxl|Pillow|pdfplumber|reportlab/)
})

test("MarkItDown is scoped to local document extraction with explicit routing and approval", () => {
  const content = read("markitdown-converter")
  for (const required of [
    "Native file read tool",
    "Host web/search tools",
    "`officecli`",
    "Direct Python",
    "--output artifacts/input.md",
    "explicit user approval before enabling any external OCR/LLM/transcription upload",
    "<skill-dir>/scripts/convert_to_markdown.py",
  ]) {
    assert.ok(content.includes(required), required)
  }
  assert.doesNotMatch(content, /Wikipedia pages, YouTube, Bing search/)
  assert.doesNotMatch(content, /convert\(["']https?:\/\//)
})

test("officecli is a slim help-driven launcher with editing verification", () => {
  const content = read("officecli")
  assert.ok(content.split("\n").length < 100, "the launcher should not duplicate the CLI schema")
  for (const required of ["help --json", "L1", "L2", "L3", "stable ID", "flush", "validate"]) {
    assert.ok(content.includes(required), required)
  }
  assert.match(content, /explicit user consent/)
  assert.doesNotMatch(content, /curl\s+-fsSL|irm\s+https?:/)
  assert.doesNotMatch(content, /MCP exposes|Specialized Skills|load_skill/)
})

test("Playwright and ast-grep stay within browser and structural boundaries", () => {
  const playwright = read("playwright-web-scraping")
  assert.match(
    playwright,
    /static pages.*native host's native web\/search tools|static pages and ordinary URL extraction, use the host's native web\/search tools/
  )
  assert.match(playwright, /Do not use Playwright to bypass CAPTCHAs, anti-bot controls/)
  assert.match(playwright, /Playwright-manager shutdown failure must not replace/)
  assert.match(playwright, /primary\.add_note/)
  assert.match(playwright, /await manager\.__aexit__/)
  assert.doesNotMatch(playwright, /async with async_playwright\(\)/)
  assert.doesNotMatch(playwright, /anti-bot measures far better/)
  assert.doesNotMatch(playwright, /--wait <seconds>/)

  const ast = read("ast-grep")
  assert.match(ast, /identifies ast-grep/)
  assert.match(ast, /--update-all/)
  assert.match(ast, /focused tests/)
  assert.match(ast, /LSP\/codegraph/)
  assert.match(ast, /Grep can match comments and strings/)
  assert.doesNotMatch(ast, /\bnpx\s+(?:-y\s+)?ast-grep|loop_engine|Refactor Mode/)
})

test("privilege guidance terminates denials and limits fallback to approved mechanics", () => {
  const content = read("privilege-escalation")
  const denial = content.indexOf("Host permission denial is terminal")
  const fallback = content.indexOf("## Approved-operation fallback chain")
  assert.ok(denial >= 0 && fallback > denial, "terminal denial must precede the fallback chain")
  for (const required of [
    "exact privileged operation",
    "terminal/authentication-mechanics failure",
    "does **not** show that the target command is authorized",
    "sudo -n true",
    "pkexec --disable-internal-agent",
    "Run `doas -n <command>`",
    "explicit approval before high-impact operations",
    "GUI authentication prompt",
    "separate argv element",
    "/usr/bin/tee",
  ]) {
    assert.ok(content.includes(required), required)
  }
  assert.doesNotMatch(content, /pkexec\s+sh\s+-c|sudo\s+-S/)
  assert.match(content, /Do not use root `sh -c`/)
})

test("privilege fallback checks sudo absence before classifying sudo probe failures", () => {
  const content = read("privilege-escalation")
  const absent = content.indexOf("Is sudo absent?")
  const probe = content.indexOf("does sudo -n true succeed?")
  const pkexec = content.indexOf("Is pkexec absent?")
  assert.ok(absent >= 0, "the chain must check command -v sudo before invoking sudo")
  assert.ok(probe > absent, "sudo absence must be handled before the sudo authentication probe")
  assert.ok(pkexec > probe, "the pkexec availability check must follow the sudo branches")
  assert.match(content, /Is sudo absent\?[^\n]*\n\s*→ Continue to the pkexec availability check/)
  assert.match(content, /command -v sudo/)
  assert.match(content, /unavailable or authentication is refused\/dismissed, stop/)
  assert.match(content, /unavailable or refused authentication channel is terminal/)
})

test("privilege fallback distinguishes absent mechanisms from terminal authentication channels", () => {
  const content = read("privilege-escalation")
  for (const required of [
    "Mechanism absence and authentication-channel failure are different outcomes",
    "Only an absent mechanism permits advancing to the next mechanism",
    "An unavailable, refused, dismissed, or unauthorized authentication channel is terminal",
    "never proceed from pkexec to run0",
    "Is pkexec absent?",
    "Is run0 absent?",
  ]) {
    assert.ok(content.includes(required), required)
  }

  const pkexec = content.indexOf("If pkexec is present")
  const terminal = content.indexOf("never proceed from pkexec to run0")
  const run0 = content.indexOf("## run0 and doas")
  assert.ok(
    pkexec >= 0 && terminal > pkexec && run0 > terminal,
    "pkexec channel failure must stop before run0 guidance"
  )
})
