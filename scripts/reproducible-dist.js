import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { ROOT, computeSourceFingerprint, runNpm } from "./pack-all.js"

export const BUILD_COMMAND = Object.freeze([
  "run",
  "build",
  "--workspace",
  "@omagents/omagents-dsh",
])
const BUILD_TIMEOUT_MS = 120_000

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function relativeArtifactPath(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join("/")
}

function hashDirectory(root) {
  const artifacts = {}
  const visit = (directory) => {
    if (!fs.existsSync(directory)) return
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(absolute)
      else if (entry.isFile())
        artifacts[relativeArtifactPath(root, absolute)] = sha256(fs.readFileSync(absolute))
    }
  }
  visit(root)
  return artifacts
}

function artifactTreeHash(artifacts) {
  const hash = createHash("sha256")
  for (const artifactPath of Object.keys(artifacts).sort()) {
    hash.update(artifactPath)
    hash.update("\0")
    hash.update(artifacts[artifactPath])
    hash.update("\n")
  }
  return hash.digest("hex")
}

export function compareDistArtifacts(firstDirectory, secondDirectory) {
  const first = hashDirectory(firstDirectory)
  const second = hashDirectory(secondDirectory)
  const artifactPaths = [...new Set([...Object.keys(first), ...Object.keys(second)])].sort()
  const artifacts = artifactPaths.map((artifactPath) => {
    const firstSha256 = first[artifactPath] ?? null
    const secondSha256 = second[artifactPath] ?? null
    const status =
      firstSha256 === null
        ? "only-in-second"
        : secondSha256 === null
          ? "only-in-first"
          : firstSha256 === secondSha256
            ? "stable"
            : "unstable"
    return { path: artifactPath, status, firstSha256, secondSha256 }
  })
  const count = (status) => artifacts.filter((artifact) => artifact.status === status).length
  const stable = count("stable")
  const unstable = count("unstable")
  const onlyInFirst = count("only-in-first")
  const onlyInSecond = count("only-in-second")
  return {
    summary: {
      total: artifacts.length,
      stable,
      unstable,
      onlyInFirst,
      onlyInSecond,
      reproducible: unstable === 0 && onlyInFirst === 0 && onlyInSecond === 0,
    },
    firstTreeSha256: artifactTreeHash(first),
    secondTreeSha256: artifactTreeHash(second),
    artifacts,
  }
}

function copyInput(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.cpSync(source, destination, { recursive: true, dereference: true })
}

function linkDirectory(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.symlinkSync(source, destination, process.platform === "win32" ? "junction" : "dir")
}

function linkDependencyEntries(installed, linked) {
  fs.mkdirSync(linked, { recursive: true })
  for (const entry of fs.readdirSync(installed, { withFileTypes: true })) {
    if (entry.name === "@omagents") continue
    const source = path.join(installed, entry.name)
    if (fs.statSync(source).isDirectory()) linkDirectory(source, path.join(linked, entry.name))
  }
}

function linkInstalledDependencies(root, copyRoot) {
  linkDependencyEntries(path.join(root, "node_modules"), path.join(copyRoot, "node_modules"))
  // Resolve the workspace dependency to this copy, never back to the checkout.
  linkDirectory(
    path.join(copyRoot, "packages/core"),
    path.join(copyRoot, "node_modules/@omagents/core")
  )
  const workspaceDependencies = path.join(root, "packages/dsh/node_modules")
  if (fs.existsSync(workspaceDependencies)) {
    linkDependencyEntries(workspaceDependencies, path.join(copyRoot, "packages/dsh/node_modules"))
  }
}

function createIsolatedCopy(root, copyRoot) {
  for (const file of ["package.json", "package-lock.json"]) {
    copyInput(path.join(root, file), path.join(copyRoot, file))
  }
  for (const file of ["package.json", "tsconfig.json", "tsdown.client.config.ts"]) {
    copyInput(path.join(root, "packages/dsh", file), path.join(copyRoot, "packages/dsh", file))
  }
  copyInput(path.join(root, "packages/dsh/src"), path.join(copyRoot, "packages/dsh/src"))
  copyInput(
    path.join(root, "packages/core/package.json"),
    path.join(copyRoot, "packages/core/package.json")
  )
  copyInput(path.join(root, "packages/core/src"), path.join(copyRoot, "packages/core/src"))
  linkInstalledDependencies(root, copyRoot)
}

export async function verifyReproducibleDist({
  root = ROOT,
  tempBase = os.tmpdir(),
  runNpm: runBuild = runNpm,
} = {}) {
  const checkout = path.resolve(root)
  const dshSource = path.join(checkout, "packages/dsh/src")
  const trackedDist = path.join(checkout, "packages/dsh/dist")
  const sourceBefore = hashDirectory(dshSource)
  const distBefore = hashDirectory(trackedDist)
  fs.mkdirSync(tempBase, { recursive: true })
  const scratch = fs.mkdtempSync(path.join(tempBase, "omagents-reproducible-dist-"))
  try {
    const builds = []
    for (const id of ["first", "second"]) {
      const copyRoot = path.join(scratch, id)
      createIsolatedCopy(checkout, copyRoot)
      await runBuild([...BUILD_COMMAND], {
        cwd: copyRoot,
        echo: false,
        timeoutMs: BUILD_TIMEOUT_MS,
      })
      const output = path.join(copyRoot, "packages/dsh/dist")
      assert.equal(fs.existsSync(output), true, `The ${id} build produced no dist directory`)
      assert.equal(fs.statSync(output).isDirectory(), true)
      const artifacts = hashDirectory(output)
      assert.ok(
        Object.keys(artifacts).length > 0,
        `The ${id} build produced an empty dist directory`
      )
      builds.push({
        id,
        artifactCount: Object.keys(artifacts).length,
        artifactTreeSha256: artifactTreeHash(artifacts),
      })
    }

    const comparison = compareDistArtifacts(
      path.join(scratch, "first/packages/dsh/dist"),
      path.join(scratch, "second/packages/dsh/dist")
    )
    const sourceAfter = hashDirectory(dshSource)
    const distAfter = hashDirectory(trackedDist)
    assert.deepEqual(sourceAfter, sourceBefore, "The verification modified the DSH source tree")
    assert.deepEqual(distAfter, distBefore, "The verification modified the tracked DSH dist tree")

    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      package: "@omagents/omagents-dsh",
      command: `npm ${BUILD_COMMAND.join(" ")}`,
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      sourceSha256: computeSourceFingerprint(checkout),
      sourceInputs: {
        beforeSha256: artifactTreeHash(sourceBefore),
        afterSha256: artifactTreeHash(sourceAfter),
        unchanged: true,
      },
      trackedDist: {
        beforeSha256: artifactTreeHash(distBefore),
        afterSha256: artifactTreeHash(distAfter),
        unchanged: true,
      },
      builds,
      ...comparison,
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  if (process.argv.length !== 2) {
    console.error("Usage: node scripts/reproducible-dist.js")
    process.exitCode = 1
  } else {
    try {
      const report = await verifyReproducibleDist()
      console.log(JSON.stringify(report, null, 2))
    } catch (error) {
      console.error(error.stack || error.message)
      process.exitCode = 1
    }
  }
}
