import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { ROOT } from "./pack-all.js"
import { acquireReleaseLease } from "./release-lease.js"
import {
  assertCleanWorkingTree,
  assertExactSemver,
  CORE_PACKAGE,
  readGitStatus,
  readReleasePlan,
} from "./release-utils.js"

function serialized(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function writeStagedFile(filePath, contents, mode) {
  const descriptor = fs.openSync(filePath, "wx", mode)
  try {
    fs.writeFileSync(descriptor, contents)
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

function writeVersionUpdates(current, updates, lease, replaceFile) {
  const stagingDirectory = path.join(
    path.dirname(lease.path),
    `release-version-staging-${lease.owner.token}`
  )
  const newDirectory = path.join(stagingDirectory, "new")
  const originalDirectory = path.join(stagingDirectory, "original")
  const rollbackDirectory = path.join(stagingDirectory, "rollback")
  const pending = updates.map((update) => ({
    ...update,
    bytes: Buffer.from(update.contents ?? serialized(update.value), "utf8"),
  }))
  const entries = []
  const touched = new Set()

  try {
    fs.mkdirSync(newDirectory, { recursive: true })
    fs.mkdirSync(originalDirectory, { recursive: true })
    for (const [index, update] of pending.entries()) {
      const original = fs.readFileSync(update.filePath)
      const mode = fs.statSync(update.filePath).mode & 0o777
      const stagedPath = path.join(newDirectory, `${index}.staged`)
      const originalPath = path.join(originalDirectory, `${index}.staged`)
      writeStagedFile(stagedPath, update.bytes, mode)
      writeStagedFile(originalPath, original, mode)
      entries.push({ ...update, original, mode, stagedPath, originalPath })
    }
    writeStagedFile(
      path.join(stagingDirectory, "transaction.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          files: entries.map((entry) => path.relative(current.root, entry.filePath)),
        },
        null,
        2
      )}\n`,
      0o600
    )

    for (const [index, entry] of entries.entries()) {
      if (!fs.readFileSync(entry.filePath).equals(entry.original)) {
        throw new Error(`${entry.filePath} changed while its version write was being staged`)
      }
      // Mark the attempt before calling the replacement boundary: an injected
      // or filesystem error may occur after the rename has taken effect.
      touched.add(index)
      replaceFile(entry.stagedPath, entry.filePath)
    }
    const plan = readReleasePlan(current.root)
    fs.rmSync(stagingDirectory, { recursive: true, force: true })
    return plan
  } catch (error) {
    const rollbackErrors = []
    if (touched.size > 0) {
      fs.mkdirSync(rollbackDirectory, { recursive: true })
      for (const index of [...touched].reverse()) {
        const entry = entries[index]
        try {
          const rollbackPath = path.join(rollbackDirectory, `${index}.staged`)
          fs.copyFileSync(entry.originalPath, rollbackPath)
          fs.chmodSync(rollbackPath, entry.mode)
          fs.renameSync(rollbackPath, entry.filePath)
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError)
        }
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        `Version write failed and rollback was incomplete; original bytes and transaction metadata remain at ${stagingDirectory}`
      )
    }
    fs.rmSync(stagingDirectory, { recursive: true, force: true })
    throw error
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Rewrite the release-candidate version marker in every root README so a
 * version bump does not leave the five-language docs stale. Only an existing
 * README that already names the previous version is staged; fixtures without
 * README files keep their previous behavior. The documentation test still pins
 * that every README names the aligned version.
 */
function readmeVersionUpdates(root, previousVersion, nextVersion) {
  const pattern = new RegExp(
    `(?<![0-9A-Za-z.+-])${escapeRegExp(previousVersion)}(?![0-9A-Za-z.+-])`,
    "g"
  )
  return fs
    .readdirSync(root)
    .filter((file) => /^README(?:\..+)?\.md$/.test(file))
    .sort()
    .flatMap((file) => {
      const filePath = path.join(root, file)
      if (!fs.statSync(filePath).isFile()) return []
      const text = fs.readFileSync(filePath, "utf8")
      if (!text.includes(previousVersion)) return []
      const next = text.replace(pattern, nextVersion)
      return next === text ? [] : [{ filePath, contents: next }]
    })
}

export function setReleaseVersion(
  version,
  { root = ROOT, gitStatus = readGitStatus, replaceFile = fs.renameSync } = {}
) {
  assertExactSemver(version)
  const lease = acquireReleaseLease(root, "set-release-version")
  try {
    assertCleanWorkingTree(root, gitStatus)
    const current = readReleasePlan(root)
    const previousVersion = current.version

    const rootManifestPath = path.join(current.root, "package.json")
    const rootManifest = JSON.parse(fs.readFileSync(rootManifestPath, "utf8"))
    const lockfilePath = path.join(current.root, "package-lock.json")
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, "utf8"))
    const manifests = current.packages.map((pkg) => ({
      pkg,
      value: JSON.parse(fs.readFileSync(pkg.manifestPath, "utf8")),
    }))

    rootManifest.version = version
    lockfile.version = version
    lockfile.packages[""].version = version
    for (const { pkg, value } of manifests) {
      value.version = version
      const lockEntry = lockfile.packages[`packages/${pkg.id}`]
      lockEntry.version = version
      if (pkg.id !== "core") {
        value.dependencies[CORE_PACKAGE] = version
        lockEntry.dependencies[CORE_PACKAGE] = version
      }
    }

    return writeVersionUpdates(
      current,
      [
        { filePath: rootManifestPath, value: rootManifest },
        ...manifests.map(({ pkg, value }) => ({ filePath: pkg.manifestPath, value })),
        { filePath: lockfilePath, value: lockfile },
        ...readmeVersionUpdates(current.root, previousVersion, version),
      ],
      lease,
      replaceFile
    )
  } finally {
    lease.release()
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  const args = process.argv.slice(2)
  if (args.length !== 1) {
    console.error("Usage: node scripts/set-release-version.js <exact-version>")
    process.exitCode = 1
  } else {
    try {
      const plan = setReleaseVersion(args[0])
      console.log(`Aligned all five packages and workspace lockfile at ${plan.version}`)
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
