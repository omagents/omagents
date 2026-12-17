import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

const MANIFEST_NAME = ".manifest.json"

export function piSkillDirectory(configDir, version) {
  return path.join(configDir, "omagents", "skills", version)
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
  return crypto.createHash("sha256").update(content, "utf8").digest("hex")
}

function fileMatches(target, digest) {
  try {
    return hashContent(fs.readFileSync(target, "utf8")) === digest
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
  fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 })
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

/**
 * Materialize the rendered Pi skill catalog into a versioned cache directory.
 *
 * Pi already advertises skills lazily; this never injects skill bodies into the
 * provider request. The directory is derived state: deleting it only forces a
 * rebuild on the next session. One failing skill never removes the others.
 */
export function materializePiSkills({
  configDir,
  core,
  version = resolveCoreVersion(core),
  onError,
} = {}) {
  if (!configDir) throw new TypeError("materializePiSkills requires configDir")
  if (!core?.listSkillDefinitions || !core?.renderSkillForHost) {
    throw new TypeError("materializePiSkills requires listSkillDefinitions and renderSkillForHost")
  }

  const directory = piSkillDirectory(configDir, version)
  fs.mkdirSync(directory, { recursive: true })

  const definitions = core.listSkillDefinitions({ host: "pi" })
  const previous = readManifest(directory)
  const written = []
  const failures = []
  const skills = {}

  for (const definition of definitions) {
    try {
      const rendered = core.renderSkillForHost(definition, "pi")
      const digest = hashContent(rendered.content)
      const target = path.join(directory, definition.id, "SKILL.md")
      const unchanged = previous?.skills?.[definition.id] === digest && fileMatches(target, digest)

      if (!unchanged) {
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

  return { skillPaths: [directory], written, failures }
}
