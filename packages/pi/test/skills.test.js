import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"
import { runDoctor } from "@omagents/core/hooks/doctor.js"

import { createPiDoctorAdapter } from "../bin/doctor.js"
import { discoverPiSkillNames, materializePiSkills, piSkillDirectory } from "../src/skills.js"
import { removePiTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..")
const BRAINSTORMING_DESCRIPTION =
  "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan."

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

function snapshotTree(root) {
  const snapshot = []
  const visit = (directory) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const filePath = path.join(directory, entry.name)
      const stats = fs.lstatSync(filePath)
      const relative = path.relative(root, filePath)
      if (stats.isDirectory()) {
        snapshot.push({ path: relative, type: "directory", mtimeMs: stats.mtimeMs })
        visit(filePath)
      } else {
        snapshot.push({
          path: relative,
          type: "file",
          mtimeMs: stats.mtimeMs,
          content: fs.readFileSync(filePath).toString("base64"),
        })
      }
    }
  }
  visit(root)
  return snapshot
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

test("materializes brainstorming root companions and a script byte-for-byte", (t) => {
  const configDir = makeConfigDir(t)
  const result = materializePiSkills({ configDir, core, version: "9.9.9" })
  const definition = core
    .listSkillDefinitions({ host: "pi" })
    .find((skill) => skill.id === "brainstorming")
  assert.ok(definition)
  const delivered = path.join(result.skillPaths[0], "brainstorming")

  assert.deepEqual(fs.readdirSync(delivered).sort(), [
    "SKILL.md",
    "builder-check-prompt.md",
    "scripts",
    "visual-companion.md",
  ])
  for (const relative of ["builder-check-prompt.md", "visual-companion.md", "scripts/helper.js"]) {
    assert.deepEqual(
      fs.readFileSync(path.join(delivered, ...relative.split("/"))),
      fs.readFileSync(path.join(definition.directory, ...relative.split("/"))),
      `${relative} must survive real Pi materialization byte-for-byte`
    )
  }
})

test("same-version asset digest changes refresh companions and scripts", (t) => {
  const configDir = makeConfigDir(t)
  const original = core
    .listSkillDefinitions({ host: "pi" })
    .find((skill) => skill.id === "brainstorming")
  assert.ok(original)
  const sourceDirectory = path.join(configDir, "brainstorming-source")
  fs.cpSync(original.directory, sourceDirectory, { recursive: true })
  const definition = {
    ...original,
    directory: sourceDirectory,
    sharedPath: path.join(sourceDirectory, "SKILL.md"),
    path: path.join(sourceDirectory, "SKILL.md"),
  }
  const isolatedCore = {
    listSkillDefinitions: () => [definition],
    renderSkillForHost: core.renderSkillForHost,
  }
  const version = "9.9.9"
  const cacheDirectory = materializePiSkills({
    configDir,
    core: isolatedCore,
    version,
  }).skillPaths[0]
  const manifestPath = path.join(cacheDirectory, ".manifest.json")

  for (const relative of ["builder-check-prompt.md", "visual-companion.md", "scripts/helper.js"]) {
    const previousDigest = JSON.parse(fs.readFileSync(manifestPath, "utf8")).skills.brainstorming
    const source = path.join(sourceDirectory, ...relative.split("/"))
    fs.appendFileSync(source, `\nsame-version digest fixture: ${relative}\n`)
    const refreshed = materializePiSkills({ configDir, core: isolatedCore, version })

    assert.deepEqual(
      refreshed.written,
      ["brainstorming"],
      `${relative} must change the asset digest`
    )
    assert.deepEqual(
      fs.readFileSync(path.join(cacheDirectory, "brainstorming", ...relative.split("/"))),
      fs.readFileSync(source),
      `${relative} must be refreshed under the same Core version`
    )
    const nextDigest = JSON.parse(fs.readFileSync(manifestPath, "utf8")).skills.brainstorming
    assert.notEqual(nextDigest, previousDigest, `${relative} must change the manifest digest`)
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

test("an effective-description digest change rewrites the same-version Pi cache", (t) => {
  const configDir = makeConfigDir(t)
  const version = "9.9.9"
  const legacyCore = {
    listSkillDefinitions: core.listSkillDefinitions,
    renderSkillForHost(definition, host) {
      const rendered = core.renderSkillForHost(definition, host)
      if (definition.source !== "superpowers" || definition.id !== "brainstorming") {
        return rendered
      }
      const upstream = core.parseSkillFrontmatter(
        fs.readFileSync(path.join(definition.directory, "SKILL.md"), "utf8")
      ).frontmatter.description
      return {
        ...rendered,
        content: rendered.content.replace(
          `description: ${JSON.stringify(BRAINSTORMING_DESCRIPTION)}`,
          `description: ${JSON.stringify(upstream)}`
        ),
      }
    },
  }
  const first = materializePiSkills({ configDir, core: legacyCore, version })
  const target = path.join(first.skillPaths[0], "brainstorming", "SKILL.md")

  const second = materializePiSkills({ configDir, core, version })

  assert.deepEqual(second.written, ["brainstorming"])
  assert.ok(
    fs
      .readFileSync(target, "utf8")
      .includes(`description: ${JSON.stringify(BRAINSTORMING_DESCRIPTION)}`),
    "Pi must materialize the changed effective frontmatter under the same Core version"
  )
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
  writeSkill(path.join(home, ".agents", "skills"), "invalid-name", { name: "Invalid_Name" })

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

test("doctor diagnoses a real override without synchronizing or deleting skill files", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-doctor-readonly-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const configDir = path.join(root, "config")
  const home = path.join(root, "home")
  const version = "9.9.9"
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({ packages: ["npm:@omagents/omagents-pi@1.0.0"] })
  )
  materializePiSkills({ configDir, core, version })
  const override = writeSkill(path.join(home, ".agents", "skills"), "officecli")
  const before = snapshotTree(root)

  const report = await runDoctor(
    createPiDoctorAdapter({
      configDir,
      home,
      env: {},
      hostVersion: "fixture-version",
      coreVersion: version,
      isProjectTrusted: false,
      expectedSkills: { skills: core.listSkillDefinitions({ host: "pi" }) },
      mcpServers: {},
      probes: { python: () => ({ status: "pass" }) },
    })
  )

  assert.deepEqual(snapshotTree(root), before)
  assert.equal(fs.existsSync(path.join(override, "SKILL.md")), true)
  assert.equal(
    fs.existsSync(path.join(piSkillDirectory(configDir, version), "officecli", "SKILL.md")),
    true
  )
  const skills = report.checks.find((check) => check.id === "skills")
  assert.equal(skills.status, "warn")
  assert.equal(skills.evidence.cachedCount, 31)
  assert.deepEqual(skills.evidence.missing, [])
  assert.deepEqual(skills.evidence.overriddenIds, ["officecli"])
  assert.deepEqual(skills.evidence.shadowedSkills, [{ id: "officecli", source: "user-agents" }])
  assert.equal(JSON.stringify(skills).includes(root), false)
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
