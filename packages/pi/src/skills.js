import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"

import { parseSkillFrontmatter } from "@omagents/core"

const require = createRequire(import.meta.url)

const MANIFEST_NAME = ".manifest.json"

export function piSkillDirectory(configDir, version) {
  return path.join(configDir, "omagents", "skills", version)
}

function readDeclaredSkillName(file) {
  try {
    const { frontmatter } = parseSkillFrontmatter(fs.readFileSync(file, "utf8"))
    const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : ""
    const description =
      typeof frontmatter.description === "string" ? frontmatter.description.trim() : ""
    if (!name || !description) return null
    if (name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return null
    if (description.length > 1024) return null
    return name
  } catch {
    return null
  }
}

function collectSkillNamesFromRoot(root, names, visited) {
  try {
    if (!fs.statSync(root).isDirectory()) return
  } catch {
    return
  }

  const stack = [{ directory: root, topLevel: true }]
  while (stack.length > 0) {
    const { directory, topLevel } = stack.pop()
    let real
    try {
      real = fs.realpathSync(directory)
    } catch {
      continue
    }
    if (visited.has(real)) continue
    visited.add(real)

    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const fullPath = path.join(directory, entry.name)
      let stats
      try {
        stats = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (stats.isDirectory()) {
        stack.push({ directory: fullPath, topLevel: false })
        continue
      }
      if (!stats.isFile()) continue
      const isSkillFile = entry.name === "SKILL.md" || (topLevel && entry.name.endsWith(".md"))
      if (!isSkillFile) continue
      const name = readDeclaredSkillName(fullPath)
      if (name) names.add(name)
    }
  }
}

function projectSkillRoots(cwd) {
  const roots = [path.join(cwd, ".pi", "skills")]
  let current = path.resolve(cwd)
  while (true) {
    roots.push(path.join(current, ".agents", "skills"))
    if (fs.existsSync(path.join(current, ".git"))) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return roots
}

/**
 * Names Pi discovers ahead of extension-provided skills: user-level agent
 * directories, and project directories only when the project is trusted.
 * A same-named OmAgents skill would be skipped by Pi with a collision warning,
 * so it is not materialized at all. Skills Pi itself would reject (no valid
 * name or description) do not reserve a name.
 */
export function discoverPiSkillNames({
  configDir,
  home = os.homedir(),
  cwd = process.cwd(),
  isProjectTrusted = false,
} = {}) {
  const roots = []
  if (configDir) roots.push(path.join(configDir, "skills"))
  if (home) roots.push(path.join(home, ".agents", "skills"))
  if (isProjectTrusted && cwd) roots.push(...projectSkillRoots(cwd))

  const names = new Set()
  const visited = new Set()
  for (const root of roots) collectSkillNamesFromRoot(root, names, visited)
  return names
}

function resolveCoreVersion(core) {
  try {
    return require("@omagents/core/package.json").version
  } catch {
    const root = core?.getCorePaths?.().root
    if (root) {
      return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version
    }
  }
  return "unknown"
}

function hashContent(content) {
  return crypto.createHash("sha256").update(content).digest("hex")
}

function fileMatches(target, digest) {
  try {
    return hashContent(fs.readFileSync(target)) === digest
  } catch {
    return false
  }
}

function readManifest(directory) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(directory, MANIFEST_NAME), "utf8"))
    if (parsed && typeof parsed.skills === "object" && parsed.skills !== null) return parsed
  } catch {
    // A missing or corrupt manifest simply forces a rebuild.
  }
  return null
}

function writeAtomic(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`
  fs.writeFileSync(temporary, content, { mode: 0o600 })
  fs.rmSync(target, { force: true })
  fs.renameSync(temporary, target)
}

function removeDirectory(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true })
  } catch {
    // A cache directory that cannot be removed stays and is retried next session.
  }
}

const ASSET_DIRECTORIES = ["scripts", "templates", "agents", "references", "prompts"]
const ROOT_SKILL_DOCUMENT = /^SKILL(?:\.[A-Za-z0-9-]+)*\.md$/

function collectAssetFiles(root) {
  const files = []
  const addFile = (source) => {
    const contents = fs.readFileSync(source)
    files.push({
      relative: path.relative(root, source).split(path.sep).join("/"),
      source,
      contents,
      digest: hashContent(contents),
    })
  }

  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      entry.name === MANIFEST_NAME ||
      entry.name.endsWith(".pyc") ||
      ROOT_SKILL_DOCUMENT.test(entry.name)
    ) {
      continue
    }
    addFile(path.join(root, entry.name))
  }

  for (const directoryName of ASSET_DIRECTORIES) {
    const assetRoot = path.join(root, directoryName)
    if (!fs.existsSync(assetRoot)) continue
    const pending = [assetRoot]
    while (pending.length > 0) {
      const directory = pending.pop()
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === "__pycache__") continue
        const source = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          pending.push(source)
        } else if (entry.isFile() && !entry.name.endsWith(".pyc")) {
          addFile(source)
        }
      }
    }
  }
  return files.sort((left, right) => left.relative.localeCompare(right.relative))
}

function assetsMatch(skillDirectory, expected) {
  const actual = collectAssetFiles(skillDirectory)
  return (
    actual.length === expected.length &&
    actual.every(
      (file, index) =>
        file.relative === expected[index].relative && file.digest === expected[index].digest
    )
  )
}

function writeAssets(skillDirectory, assets) {
  for (const file of assets) {
    writeAtomic(path.join(skillDirectory, ...file.relative.split("/")), file.contents)
  }
}

/**
 * Materialize the rendered Pi skill catalog into a versioned cache directory.
 *
 * Pi already advertises skills lazily; this never injects skill bodies into the
 * provider request. The directory is derived state: deleting it only forces a
 * rebuild on the next session. One failing skill never removes the others.
 * Names in `reservedNames` are already provided by a higher-priority Pi skill
 * location, so they are skipped and any stale cached copy is removed.
 */
export function materializePiSkills({
  configDir,
  core,
  version = resolveCoreVersion(core),
  reservedNames = [],
  onError,
} = {}) {
  if (!configDir) throw new TypeError("materializePiSkills requires configDir")
  if (!core?.listSkillDefinitions || !core?.renderSkillForHost) {
    throw new TypeError("materializePiSkills requires listSkillDefinitions and renderSkillForHost")
  }

  const reserved = reservedNames instanceof Set ? reservedNames : new Set(reservedNames ?? [])
  const directory = piSkillDirectory(configDir, version)
  fs.mkdirSync(directory, { recursive: true })

  const definitions = core.listSkillDefinitions({ host: "pi" })
  const previous = readManifest(directory)
  const written = []
  const skipped = []
  const failures = []
  const skills = {}

  for (const definition of definitions) {
    if (reserved.has(definition.id) || (definition.name && reserved.has(definition.name))) {
      removeDirectory(path.join(directory, definition.id))
      skipped.push(definition.id)
      continue
    }
    try {
      const rendered = core.renderSkillForHost(definition, "pi")
      const assets = collectAssetFiles(definition.directory)
      const contentDigest = hashContent(rendered.content)
      const digest = hashContent(
        JSON.stringify({
          content: contentDigest,
          assets: assets.map(({ relative, digest }) => ({ relative, digest })),
        })
      )
      const skillDirectory = path.join(directory, definition.id)
      const target = path.join(skillDirectory, "SKILL.md")
      const unchanged =
        previous?.skills?.[definition.id] === digest &&
        fileMatches(target, contentDigest) &&
        assetsMatch(skillDirectory, assets)

      if (!unchanged) {
        removeDirectory(skillDirectory)
        writeAssets(skillDirectory, assets)
        writeAtomic(target, rendered.content)
        written.push(definition.id)
      }
      skills[definition.id] = digest
    } catch (error) {
      failures.push({ id: definition.id, error })
      onError?.(error, definition)
      removeDirectory(path.join(directory, definition.id))
    }
  }

  fs.writeFileSync(
    path.join(directory, MANIFEST_NAME),
    `${JSON.stringify({ version, skills }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  )

  return { skillPaths: [directory], written, skipped, failures }
}
