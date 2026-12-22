import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { discoverPiSkillNames, materializePiSkills, piSkillDirectory } from "../src/skills.js"
import { removePiTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..")

function makeConfigDir(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-skills-"))
  t.after(() => removePiTempProfile(configDir))
  return configDir
}

function writeSkill(skillsRoot, directoryName, { name = directoryName, description } = {}) {
  const directory = path.join(skillsRoot, directoryName)
  fs.mkdirSync(directory, { recursive: true })
  const frontmatter = [`name: ${name}`]
  if (description !== null) frontmatter.push(`description: ${description ?? "Use when testing."}`)
  fs.writeFileSync(
    path.join(directory, "SKILL.md"),
    `---\n${frontmatter.join("\n")}\n---\n\n# ${name}\n`,
    { mode: 0o600 }
  )
  return directory
}

test("materializes all 31 rendered Pi skills into a versioned cache", (t) => {
  const configDir = makeConfigDir(t)
  const version = "9.9.9"
  const first = materializePiSkills({ configDir, core, version })

  assert.equal(first.skillPaths.length, 1)
  assert.equal(first.skillPaths[0], piSkillDirectory(configDir, version))
  assert.equal(first.written.length, 31)
  assert.deepEqual(first.failures, [])

  const entries = fs
    .readdirSync(first.skillPaths[0], { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
  assert.equal(entries.length, 31)

  for (const id of ["brainstorming", "deep-research", "hyperplan", "refactor"]) {
    const body = fs.readFileSync(path.join(first.skillPaths[0], id, "SKILL.md"), "utf8")
    assert.match(body, /^---\nname:/, `${id} must carry frontmatter`)
    assert.doesNotMatch(body, /tools\.websearch\.search/, `${id} must not leak OpenCode V2 names`)
  }

  const research = fs.readFileSync(
    path.join(first.skillPaths[0], "deep-research", "SKILL.md"),
    "utf8"
  )
  assert.match(research, /Pi Deep Research/)
  assert.match(research, /mcp__websearch__search/)
  const referencesSource = path.join(
    ROOT,
    "packages",
    "core",
    "skills",
    "deep-research",
    "references"
  )
  for (const name of fs.readdirSync(referencesSource)) {
    assert.deepEqual(
      fs.readFileSync(path.join(first.skillPaths[0], "deep-research", "references", name)),
      fs.readFileSync(path.join(referencesSource, name)),
      `${name} must be materialized byte-for-byte with the Pi skill`
    )
  }
})

test("a complete cache for the same version is reused without rewriting files", (t) => {
  const configDir = makeConfigDir(t)
  const version = "9.9.9"
  const first = materializePiSkills({ configDir, core, version })
  const target = path.join(first.skillPaths[0], "brainstorming", "SKILL.md")
  const before = fs.statSync(target).mtimeMs

  const second = materializePiSkills({ configDir, core, version })

  assert.equal(second.skillPaths[0], first.skillPaths[0])
  assert.deepEqual(second.written, [])
  assert.equal(fs.statSync(target).mtimeMs, before)
})

test("a changed render is rewritten even under the same version", (t) => {
  const configDir = makeConfigDir(t)
  const version = "9.9.9"
  const first = materializePiSkills({ configDir, core, version })
  const target = path.join(first.skillPaths[0], "brainstorming", "SKILL.md")
  fs.writeFileSync(target, "stale content", { mode: 0o600 })

  const second = materializePiSkills({ configDir, core, version })

  assert.deepEqual(second.written, ["brainstorming"])
  assert.match(fs.readFileSync(target, "utf8"), /^---\nname:/)
})

test("a new Core version materializes a fresh cache directory", (t) => {
  const configDir = makeConfigDir(t)
  const first = materializePiSkills({ configDir, core, version: "1.0.0" })
  const second = materializePiSkills({ configDir, core, version: "1.0.1" })

  assert.notEqual(second.skillPaths[0], first.skillPaths[0])
  assert.equal(second.written.length, 31)
})

test("one unreadable skill fails alone and the other 30 stay available", (t) => {
  const configDir = makeConfigDir(t)
  const failures = []
  const fakeCore = {
    listSkillDefinitions: core.listSkillDefinitions,
    renderSkillForHost(definition, host) {
      if (definition.id === "refactor") throw new Error("unreadable refactor skill")
      return core.renderSkillForHost(definition, host)
    },
  }

  const result = materializePiSkills({
    configDir,
    core: fakeCore,
    version: "9.9.9",
    onError: (error, definition) => failures.push([error.message, definition.id]),
  })

  assert.equal(result.written.length, 30)
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].id, "refactor")
  assert.match(result.failures[0].error.message, /unreadable refactor skill/)
  assert.deepEqual(failures, [["unreadable refactor skill", "refactor"]])
  assert.equal(fs.existsSync(path.join(result.skillPaths[0], "refactor")), false)
  assert.equal(fs.existsSync(path.join(result.skillPaths[0], "brainstorming", "SKILL.md")), true)
})

test("materialized files are owner-only on POSIX", (t) => {
  if (process.platform === "win32") return
  const configDir = makeConfigDir(t)
  const result = materializePiSkills({ configDir, core, version: "9.9.9" })
  const mode = fs.statSync(path.join(result.skillPaths[0], "brainstorming", "SKILL.md")).mode
  assert.equal(mode & 0o777, 0o600)
})

test("discovers user and trusted-project skills that outrank the materialized catalog", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-discover-"))
  t.after(() => removePiTempProfile(root))
  const home = path.join(root, "home")
  const configDir = path.join(root, "agent")
  const repo = path.join(root, "repo")
  const project = path.join(repo, "app")
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true })

  writeSkill(path.join(configDir, "skills"), "agent-local")
  writeSkill(path.join(home, ".agents", "skills"), "officecli")
  writeSkill(path.join(home, ".agents", "skills"), "renamed-dir", { name: "custom-name" })
  writeSkill(path.join(project, ".pi", "skills"), "project-pi")
  writeSkill(path.join(project, ".agents", "skills"), "project-agents")
  writeSkill(path.join(repo, ".agents", "skills"), "repo-agents")
  writeSkill(path.join(root, ".agents", "skills"), "outside-repo")
  writeSkill(path.join(project, ".pi", "skills"), "no-description", { description: null })

  const untrusted = discoverPiSkillNames({
    configDir,
    home,
    cwd: project,
    isProjectTrusted: false,
  })
  assert.deepEqual(
    [...untrusted].sort(),
    ["agent-local", "custom-name", "officecli"],
    "untrusted discovery keeps only user-level skills"
  )

  const trusted = discoverPiSkillNames({
    configDir,
    home,
    cwd: project,
    isProjectTrusted: true,
  })
  assert.deepEqual(
    [...trusted].sort(),
    ["agent-local", "custom-name", "officecli", "project-agents", "project-pi", "repo-agents"],
    "trusted discovery stops at the repository root and ignores skills without descriptions"
  )
})

test("skips overridden skills, removes stale copies, and restores them when no longer overridden", (t) => {
  const configDir = makeConfigDir(t)
  const version = "9.9.9"
  const first = materializePiSkills({ configDir, core, version })
  assert.equal(first.skipped.length, 0)
  assert.equal(fs.existsSync(path.join(first.skillPaths[0], "officecli", "SKILL.md")), true)

  const second = materializePiSkills({
    configDir,
    core,
    version,
    reservedNames: new Set(["officecli"]),
  })
  assert.deepEqual(second.skipped, ["officecli"])
  assert.equal(second.written.includes("officecli"), false)
  assert.equal(fs.existsSync(path.join(second.skillPaths[0], "officecli")), false)
  assert.equal(fs.existsSync(path.join(second.skillPaths[0], "brainstorming", "SKILL.md")), true)
  const manifest = JSON.parse(
    fs.readFileSync(path.join(second.skillPaths[0], ".manifest.json"), "utf8")
  )
  assert.equal(manifest.skills.officecli, undefined)

  const third = materializePiSkills({ configDir, core, version })
  assert.equal(third.skipped.length, 0)
  assert.ok(third.written.includes("officecli"))
  assert.equal(fs.existsSync(path.join(third.skillPaths[0], "officecli", "SKILL.md")), true)
})
