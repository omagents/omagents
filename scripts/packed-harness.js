import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  ARTIFACT_ROOT,
  PACK_MANIFEST,
  PACKAGE_WORKSPACES,
  ROOT,
  computeEvalsFingerprint,
  computeLockfileFingerprint,
  computeSchemaFingerprint,
  computeSourceFingerprint,
  packAll,
  readPackManifest,
  runNpm,
} from "./pack-all.js"

export const CLEAN_ROOM_SUMMARY = path.join(ARTIFACT_ROOT, "clean-room.json")
export const OFFLINE_CACHE = path.join(ARTIFACT_ROOT, "offline-npm-cache")
export const CACHE_SEAL = path.join(OFFLINE_CACHE, "omagents-seed.json")
export const OFFLINE_SEAL_SCHEMA_VERSION = 2
export const DSH_VERSION = "0.3.0-rc.4"
const MCP_NAMES = ["agentmemory", "codegraph", "context7", "grep_app"]

export const CLEAN_ROOM_PREFIX = "omagents-clean-room-"
export const CLEAN_ROOM_OWNER_FILE = ".omagents-owner.json"
export const DEFAULT_CLEAN_ROOM_MAX_AGE_MS = 6 * 60 * 60 * 1000

function hash(value) {
  return createHash("sha256").update(value).digest("hex")
}

function cleanRoomBase(base) {
  const resolved = base ?? process.env.OMAGENTS_TEST_TMP ?? os.tmpdir()
  fs.mkdirSync(resolved, { recursive: true })
  return resolved
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function readCleanRoomOwner(directory) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(directory, CLEAN_ROOM_OWNER_FILE), "utf8"))
    return owner && typeof owner === "object" ? owner : null
  } catch {
    return null
  }
}

function readPreviousCleanRoot() {
  try {
    const summary = JSON.parse(fs.readFileSync(CLEAN_ROOM_SUMMARY, "utf8"))
    return typeof summary.cleanRoot === "string" ? summary.cleanRoot : undefined
  } catch {
    return undefined
  }
}

function resolvedPath(value) {
  const absolute = path.resolve(value)
  try {
    return fs.realpathSync(absolute)
  } catch {
    return absolute
  }
}

export function createCleanRoomRoot({
  base,
  prefix = CLEAN_ROOM_PREFIX,
  pid = process.pid,
  now = Date.now,
} = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(cleanRoomBase(base), prefix)))
  fs.writeFileSync(
    path.join(directory, CLEAN_ROOM_OWNER_FILE),
    JSON.stringify({ pid, startedAt: now() })
  )
  return directory
}

export function pruneStaleCleanRooms({
  base,
  keep = [],
  now = Date.now,
  maxAgeMs = DEFAULT_CLEAN_ROOM_MAX_AGE_MS,
  isProcessAlive: checkProcessAlive = isProcessAlive,
  warn = (message) => console.warn(message),
} = {}) {
  const root = cleanRoomBase(base)
  const kept = new Set(keep.filter(Boolean).map(resolvedPath))
  const removed = []
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch (error) {
    warn(`Unable to scan clean-room base ${root}: ${error.message}`)
    return removed
  }

  const current = now()
  for (const entry of entries) {
    if (!entry.name.startsWith(CLEAN_ROOM_PREFIX)) continue
    const candidate = path.join(root, entry.name)
    let stats
    try {
      stats = fs.lstatSync(candidate)
    } catch {
      continue
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) continue
    if (kept.has(resolvedPath(candidate)) || kept.has(path.resolve(candidate))) continue

    const owner = readCleanRoomOwner(candidate)
    if (owner && Number.isInteger(owner.pid) && owner.pid > 0 && checkProcessAlive(owner.pid)) {
      continue
    }
    const startedAt = owner && Number.isFinite(owner.startedAt) ? owner.startedAt : stats.mtimeMs
    if (!Number.isFinite(startedAt) || current - startedAt < maxAgeMs) continue

    try {
      fs.rmSync(candidate, { recursive: true, force: true })
      removed.push(candidate)
    } catch (error) {
      warn(`Unable to remove stale clean room ${candidate}: ${error.message}`)
    }
  }
  return removed
}

function tarballDependency(artifact) {
  return pathToFileURL(artifact.tarball).href
}

function writePackage(directory, dependencies, extra = {}) {
  fs.mkdirSync(directory, { recursive: true })
  const manifest = {
    name: "omagents-clean-room-verification",
    private: true,
    type: "module",
    dependencies,
    ...extra,
  }
  fs.writeFileSync(path.join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

function packageNameFromLockKey(key) {
  const marker = key.lastIndexOf("node_modules/")
  return marker < 0 ? undefined : key.slice(marker + "node_modules/".length)
}

function resolveLockDependency(packages, fromKey, dependency) {
  let directory = fromKey
  for (;;) {
    const candidate = directory
      ? `${directory}/node_modules/${dependency}`
      : `node_modules/${dependency}`
    if (packages[candidate]) return candidate
    if (!directory) break
    const marker = directory.lastIndexOf("node_modules/")
    directory = marker < 0 ? "" : directory.slice(0, marker).replace(/\/$/, "")
  }
  return undefined
}

/**
 * Test-only fixture roots. They are part of the lockfile but not of the packed
 * production closure: the real TypeScript 6.0.3 / 7.1.2 servers and
 * typescript-language-server are exercised by the Core LSP tests and the
 * offline lifecycle evaluation. Both classes are seeded and verified together.
 */
export const TEST_FIXTURE_LOCK_ROOTS = Object.freeze([
  "node_modules/typescript-language-server",
  "node_modules/typescript-v6",
  "node_modules/typescript-v7",
])

function lockEntryName(key, entry) {
  return entry.name ?? packageNameFromLockKey(key)
}

function closureEntries(lock, rootKeys) {
  const packages = lock.packages
  const roots = new Set(rootKeys)
  const visited = new Set()
  const queue = [...roots]
  while (queue.length > 0) {
    const key = queue.shift()
    if (!key || visited.has(key)) continue
    const entry = packages[key]
    if (!entry) throw new Error(`The lockfile is missing production dependency ${key}`)
    visited.add(key)
    const dependencies = {
      ...entry.dependencies,
      ...entry.optionalDependencies,
    }
    for (const [peer, range] of Object.entries(entry.peerDependencies ?? {})) {
      if (!entry.peerDependenciesMeta?.[peer]?.optional) dependencies[peer] = range
    }
    for (const dependency of Object.keys(dependencies)) {
      const resolved = resolveLockDependency(packages, key, dependency)
      if (resolved) queue.push(resolved)
      else if (!entry.optionalDependencies?.[dependency]) {
        throw new Error(`Unable to resolve ${dependency} required by ${key}`)
      }
    }
  }

  return [...visited].map((key) => ({
    key,
    entry: packages[key],
    name: lockEntryName(key, packages[key]),
  }))
}

function dependencyDescriptors(entries) {
  return entries
    .filter(({ entry, name }) => name && entry.version && /^https?:/.test(entry.resolved ?? ""))
    .map(({ entry, name }) => ({
      name,
      version: entry.version,
      resolved: entry.resolved,
      integrity: entry.integrity,
      spec: `${name}@${entry.version}`,
    }))
    .sort((a, b) => a.spec.localeCompare(b.spec))
}

function productionClosureEntries(lock) {
  const roots = new Set([
    "node_modules/@deepseek-ai/dsh",
    "node_modules/@deepseek-ai/cordis-plugin-loader",
    "node_modules/@deepseek-ai/dsh-typert-loader",
  ])
  // Every packed workspace contributes its declared production dependencies,
  // including Core's pinned vscode protocol libraries, so the offline clean
  // room can resolve the same closure the published tarballs require.
  for (const workspace of PACKAGE_WORKSPACES) {
    const manifestPath = path.join(ROOT, "packages", workspace.id, "package.json")
    if (!fs.existsSync(manifestPath)) continue
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@omagents/")) continue
      roots.add(`node_modules/${dependency}`)
    }
  }
  return closureEntries(lock, roots)
}

function productionDependencyClosure(lock) {
  return dependencyDescriptors(productionClosureEntries(lock))
}

/** The locked test-fixture closure, seeded and verified alongside production. */
export function testFixtureDependencyClosure(lock) {
  return dependencyDescriptors(closureEntries(lock, TEST_FIXTURE_LOCK_ROOTS))
}

function writeCleanLock(directory, manifest, packed) {
  const sourceLock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"))
  const packages = {
    "": {
      name: manifest.name,
      version: "0.0.0",
      dependencies: manifest.dependencies,
    },
  }
  for (const { key, entry } of productionClosureEntries(sourceLock)) {
    packages[key] = { ...entry }
    delete packages[key].dev
  }
  for (const artifact of packed.artifacts) {
    const dependency = manifest.dependencies[artifact.name]
    if (!dependency) continue
    const sourceManifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, "packages", artifact.id, "package.json"), "utf8")
    )
    packages[`node_modules/${artifact.name}`] = {
      name: artifact.name,
      version: artifact.version,
      resolved: dependency,
      integrity: artifact.integrity,
      ...(sourceManifest.dependencies ? { dependencies: sourceManifest.dependencies } : {}),
      ...(sourceManifest.bundledDependencies
        ? { bundledDependencies: sourceManifest.bundledDependencies }
        : {}),
      ...(sourceManifest.bin ? { bin: sourceManifest.bin } : {}),
      ...(sourceManifest.engines ? { engines: sourceManifest.engines } : {}),
    }
  }
  const lock = {
    name: manifest.name,
    version: "0.0.0",
    lockfileVersion: 3,
    requires: true,
    packages,
  }
  fs.writeFileSync(path.join(directory, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`)
}

function dependencyList(dependencies) {
  return dependencies.map(({ spec, resolved, integrity }) => ({ spec, resolved, integrity }))
}

/**
 * Recompute the complete offline seal from the current lockfile and the
 * versioned evidence. This is pure: it never touches the network or the cache.
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

/**
 * Fingerprint the lockfile's dependency-relevant content. Workspace version
 * alignment (the root version, each workspace package version, and the
 * workspaces' internal `@omagents/*` pins) is excluded: a release bump rewrites
 * only those fields while the fetched dependency closure stays identical, so it
 * must not invalidate the offline cache or force a network re-seed. Every
 * registry dependency change (version, resolved, integrity, closure shape) still
 * moves the fingerprint.
 */
export function lockDependencyFingerprint(lock) {
  const normalized = structuredClone(lock)
  delete normalized.version
  const rootEntry = normalized.packages?.[""]
  if (rootEntry && typeof rootEntry === "object") delete rootEntry.version
  for (const [key, entry] of Object.entries(normalized.packages ?? {})) {
    if (!key.startsWith("packages/") || !entry || typeof entry !== "object") continue
    delete entry.version
    if (entry.dependencies && typeof entry.dependencies === "object") {
      for (const name of Object.keys(entry.dependencies)) {
        if (name.startsWith("@omagents/")) delete entry.dependencies[name]
      }
      if (Object.keys(entry.dependencies).length === 0) delete entry.dependencies
    }
  }
  return hash(canonicalJson(normalized))
}

/**
 * Recompute the complete offline seal from the current lockfile and the
 * versioned evidence. This is pure: it never touches the network or the cache.
 */
export function buildOfflineCacheSeal({ root = ROOT, dependencies, testDependencies } = {}) {
  const lockPath = path.join(root, "package-lock.json")
  const lockBytes = fs.readFileSync(lockPath)
  const lock = JSON.parse(lockBytes.toString("utf8"))
  const resolvedDependencies = dependencies ?? productionDependencyClosure(lock)
  return {
    schemaVersion: OFFLINE_SEAL_SCHEMA_VERSION,
    lockSha256: lockDependencyFingerprint(lock),
    sourceSha256: computeSourceFingerprint(root),
    schemaSha256: computeSchemaFingerprint(root),
    evalsSha256: computeEvalsFingerprint(root),
    // Production closure required by the packed clean room.
    dependencies: dependencyList(resolvedDependencies),
    // Test-only fixture closure (the pinned real LSP servers). It is always
    // verified and seeded together with the production packages when the
    // repository lockfile drives the seal. An explicit production closure keeps
    // an empty test closure unless the caller declares one, so fixture-only
    // harness tests remain independent of the LSP fixtures.
    testDependencies: dependencyList(
      testDependencies ?? (dependencies === undefined ? testFixtureDependencyClosure(lock) : [])
    ),
  }
}

function cacheIndexEntries(cacheDir) {
  const indexRoot = path.join(cacheDir, "_cacache", "index-v5")
  const entries = []
  const walk = (directory) => {
    let children
    try {
      children = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const child of children) {
      const target = path.join(directory, child.name)
      if (child.isDirectory()) {
        walk(target)
        continue
      }
      if (!child.isFile()) continue
      let text
      try {
        text = fs.readFileSync(target, "utf8")
      } catch {
        continue
      }
      for (const line of text.split("\n")) {
        const tab = line.indexOf("\t")
        if (tab < 0) continue
        try {
          const entry = JSON.parse(line.slice(tab + 1))
          if (entry && typeof entry.key === "string") {
            entries.push({ key: entry.key, integrity: entry.integrity })
          }
        } catch {
          // A partially written cacache index entry is not evidence.
        }
      }
    }
  }
  walk(indexRoot)
  return entries
}

function sealError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Validate one seal document against the expected fingerprints/dependencies and
 * the actual offline cache index. It only reads local files.
 */
export function verifySealDocument(seal, { cacheDir = OFFLINE_CACHE, expected } = {}) {
  if (!seal || seal.schemaVersion !== OFFLINE_SEAL_SCHEMA_VERSION) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      `Offline cache seal schemaVersion must be ${OFFLINE_SEAL_SCHEMA_VERSION}; run npm run cache:seed`
    )
  }
  if (!Array.isArray(seal.dependencies) || !Array.isArray(seal.testDependencies)) {
    throw sealError("ERR_OFFLINE_CACHE_SEAL_STALE", "Offline cache seal has no dependency list")
  }
  if (expected !== undefined) {
    for (const field of ["lockSha256", "sourceSha256", "schemaSha256", "evalsSha256"]) {
      if (seal[field] !== expected[field]) {
        const label = field.replace(/Sha256$/, "")
        const remediation =
          field === "lockSha256"
            ? "run npm run cache:seed"
            : "run npm run cache:seal:offline to refresh evidence fingerprints without network"
        throw sealError(
          "ERR_OFFLINE_CACHE_SEAL_STALE",
          `Offline cache seal is stale: ${label} fingerprint changed; ${remediation}`
        )
      }
    }
    const sealDependencies = JSON.stringify(dependencyList(seal.dependencies))
    const expectedDependencies = JSON.stringify(dependencyList(expected.dependencies ?? []))
    const sealTestDependencies = JSON.stringify(dependencyList(seal.testDependencies))
    const expectedTestDependencies = JSON.stringify(dependencyList(expected.testDependencies ?? []))
    if (
      sealDependencies !== expectedDependencies ||
      sealTestDependencies !== expectedTestDependencies
    ) {
      throw sealError(
        "ERR_OFFLINE_CACHE_SEAL_STALE",
        "Offline cache seal is stale: locked dependency closure changed; run npm run cache:seed"
      )
    }
  }

  const entries = cacheIndexEntries(cacheDir)
  const keys = new Set(entries.map((entry) => entry.key))
  const integrities = new Set(
    entries.map((entry) => entry.integrity).filter((value) => typeof value === "string")
  )
  const checked = [...seal.dependencies, ...seal.testDependencies]
  const missing = checked.filter((dependency) => {
    if (typeof dependency?.integrity === "string" && dependency.integrity.length > 0) {
      // Integrity identifies the exact tarball content, so the check stays valid
      // when npm rewrites registry hosts or mirror paths.
      return !integrities.has(dependency.integrity)
    }
    if (typeof dependency?.resolved !== "string") return true
    return !keys.has(`make-fetch-happen:request-cache:${dependency.resolved}`)
  })
  if (missing.length > 0) {
    throw sealError(
      "ERR_OFFLINE_CACHE_INCOMPLETE",
      `Offline cache is incomplete; missing ${missing
        .slice(0, 5)
        .map((dependency) => dependency.spec)
        .join(", ")}; run npm run cache:seed`
    )
  }
  return {
    dependencies: seal.dependencies.length,
    testDependencies: seal.testDependencies.length,
    checkedDependencies: checked.length,
    cacheEntries: entries.length,
  }
}

/**
 * Network-free seal verification. Verification-only release steps call this,
 * and every one of them fails fast when the seal or a cache entry is missing.
 */
export function verifyOfflineCacheSeal({
  root = ROOT,
  cacheDir = OFFLINE_CACHE,
  sealPath = CACHE_SEAL,
  expected,
  echo = false,
} = {}) {
  if (!fs.existsSync(sealPath)) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_MISSING",
      `Offline cache seal is missing at ${sealPath}; run npm run cache:seed`
    )
  }
  let seal
  try {
    seal = JSON.parse(fs.readFileSync(sealPath, "utf8"))
  } catch (error) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      `Offline cache seal is unreadable (${error.message}); run npm run cache:seed`
    )
  }
  const report = verifySealDocument(seal, {
    cacheDir,
    expected: expected ?? buildOfflineCacheSeal({ root }),
  })
  if (echo) {
    console.log(
      `Offline npm cache verified (${report.dependencies} locked packages, ${report.cacheEntries} cache entries)`
    )
  }
  return report
}

/**
 * Recompute the evidence fingerprints in an existing seal without any network
 * access. The lockfile and dependency closure must already match the cached
 * resources; a changed closure still requires an explicit `cache:seed` because
 * new packages must be fetched. Verification-only steps keep using
 * `verifyOfflineCacheSeal`, which never rewrites the seal.
 */
export function refreshOfflineCacheSeal({
  root = ROOT,
  cacheDir = OFFLINE_CACHE,
  sealPath = CACHE_SEAL,
  expected,
  echo = false,
} = {}) {
  if (!fs.existsSync(sealPath)) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_MISSING",
      `Offline cache seal is missing at ${sealPath}; run npm run cache:seed`
    )
  }
  let seal
  try {
    seal = JSON.parse(fs.readFileSync(sealPath, "utf8"))
  } catch (error) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      `Offline cache seal is unreadable (${error.message}); run npm run cache:seed`
    )
  }
  if (seal.schemaVersion !== OFFLINE_SEAL_SCHEMA_VERSION || !Array.isArray(seal.dependencies)) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      "Offline cache seal is stale; run npm run cache:seed"
    )
  }
  const next = expected ?? buildOfflineCacheSeal({ root })
  if (seal.lockSha256 !== next.lockSha256) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      "Offline cache seal is stale: the lockfile dependency fingerprint changed; run npm run cache:seed"
    )
  }
  if (
    JSON.stringify(dependencyList(seal.dependencies)) !==
    JSON.stringify(dependencyList(next.dependencies))
  ) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      "Offline cache seal is stale: the locked dependency closure changed; run npm run cache:seed"
    )
  }
  if (
    JSON.stringify(dependencyList(seal.testDependencies)) !==
    JSON.stringify(dependencyList(next.testDependencies ?? []))
  ) {
    throw sealError(
      "ERR_OFFLINE_CACHE_SEAL_STALE",
      "Offline cache seal is stale: the test fixture closure changed; run npm run cache:seed"
    )
  }
  const refreshedSeal = {
    ...next,
    sourceSha256: next.sourceSha256,
    schemaSha256: next.schemaSha256,
    evalsSha256: next.evalsSha256,
  }
  const changed = ["sourceSha256", "schemaSha256", "evalsSha256"].some(
    (field) => seal[field] !== refreshedSeal[field]
  )
  if (changed) {
    fs.mkdirSync(path.dirname(sealPath), { recursive: true })
    const temporary = `${sealPath}.${process.pid}.tmp`
    fs.writeFileSync(temporary, `${JSON.stringify(refreshedSeal, null, 2)}\n`)
    fs.renameSync(temporary, sealPath)
  }
  const report = verifySealDocument(refreshedSeal, { cacheDir, expected: refreshedSeal })
  if (echo) {
    console.log(
      changed
        ? `Offline cache seal refreshed (${report.dependencies} locked packages)`
        : `Offline cache seal is current (${report.dependencies} locked packages)`
    )
  }
  return { ...report, refreshed: changed }
}

/**
 * Explicit network preparation. It is the only cache command allowed to fetch
 * from a registry; every verification path uses verifyOfflineCacheSeal instead.
 */
/**
 * The registries to try for one locked spec, in order: the lockfile origin
 * first, then the public registry. A mirror may lag or omit a locked test
 * fixture, and a missing fixture must not block an otherwise valid seed.
 */
export function seedRegistries(registry) {
  const fallback = "https://registry.npmjs.org"
  return registry === fallback ? [fallback] : [registry, fallback]
}

export async function seedOfflineCache({
  root = ROOT,
  cacheDir = OFFLINE_CACHE,
  sealPath = CACHE_SEAL,
  dependencies,
  testDependencies,
  echo = true,
  runNpm: runNpmCommand = runNpm,
} = {}) {
  const seal = buildOfflineCacheSeal({ root, dependencies, testDependencies })
  if (dependencies === undefined && testDependencies === undefined && fs.existsSync(sealPath)) {
    try {
      // Evidence-only changes (schemas, evals, gate scripts) never require a
      // network fetch; the seal is refreshed and the existing cache verified.
      refreshOfflineCacheSeal({ root, cacheDir, sealPath, expected: seal, echo: false })
      if (echo)
        console.log(`Offline npm cache is current (${seal.dependencies.length} locked packages)`)
      return { ...seal, reused: true }
    } catch {
      // A changed lockfile/closure or missing cache entry is reseeded by this
      // explicit command.
    }
  }

  const allDependencies = [...seal.dependencies, ...seal.testDependencies]
  fs.mkdirSync(cacheDir, { recursive: true })
  const registry = new URL(allDependencies[0]?.resolved ?? "https://registry.npmjs.org/").origin
  if (echo) {
    console.log(
      `Seeding ${seal.dependencies.length} production and ${seal.testDependencies.length} test locked packages into ${cacheDir}`
    )
  }
  let cursor = 0
  const failures = []
  const workers = Array.from({ length: Math.min(8, allDependencies.length) }, async () => {
    while (cursor < allDependencies.length) {
      const index = cursor++
      const dependency = allDependencies[index]
      const seed = async (target) =>
        runNpmCommand(
          ["cache", "add", dependency.spec, "--cache", cacheDir, "--registry", target],
          { env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" } }
        )
      const targets = seedRegistries(registry)
      let lastError
      for (const target of targets) {
        try {
          await seed(target)
          lastError = undefined
          break
        } catch (error) {
          lastError = error
        }
      }
      if (lastError) failures.push(`${dependency.spec}: ${lastError.message}`)
      if (echo && (index + 1) % 50 === 0) {
        console.log(`  seeded ${index + 1}/${allDependencies.length}`)
      }
    }
  })
  await Promise.all(workers)
  assert.deepEqual(failures, [], `Unable to seed the offline npm cache\n${failures.join("\n")}`)
  fs.mkdirSync(path.dirname(sealPath), { recursive: true })
  fs.writeFileSync(sealPath, `${JSON.stringify(seal, null, 2)}\n`)
  return { ...seal, reused: false }
}

function offlineEnvironment(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NODE_PATH: "",
    GITHUB_TOKEN: "",
    EXA_API_KEY: "",
    KEENABLE_API_KEY: "",
    YDC_API_KEY: "",
    CONTEXT7_API_KEY: "",
    DEEPSEEK_API_KEY: "",
    DSH_TELEMETRY_DISABLED: "1",
    npm_config_cache: OFFLINE_CACHE,
    npm_config_offline: "true",
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_fetch_retries: "0",
  }
}

async function installOffline(directory, home, packed) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))
  writeCleanLock(directory, manifest, packed)
  const result = await runNpm(
    [
      "ci",
      "--offline",
      "--ignore-scripts",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      "--cache",
      OFFLINE_CACHE,
    ],
    {
      cwd: directory,
      env: offlineEnvironment(home),
    }
  )
  const lifecycle = `${result.stdout}\n${result.stderr}`.match(
    /^>[^\n]*(?:prepare|preinstall|postinstall)(?:\s|$)/gm
  )
  assert.equal(
    lifecycle,
    null,
    `User-side lifecycle scripts ran during install:\n${lifecycle?.join("\n")}`
  )
  return { prepareScriptsRun: 0, stdout: result.stdout, stderr: result.stderr }
}

function yamlString(value) {
  return JSON.stringify(value)
}

function configureDshProfile(profileDirectory, cleanRoot) {
  const packagePath = path.join(profileDirectory, "package.json")
  const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"))
  manifest.dsh = {
    profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] },
  }
  fs.writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`)

  const fixtureDirectory = path.join(
    profileDirectory,
    "node_modules",
    "@omagents",
    "dsh-browser-fixture"
  )
  fs.mkdirSync(fixtureDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(fixtureDirectory, "package.json"),
    `${JSON.stringify({ name: "@omagents/dsh-browser-fixture", version: "0.0.0", type: "module", main: "index.js" }, null, 2)}\n`
  )
  fs.writeFileSync(
    path.join(fixtureDirectory, "index.js"),
    `export const name = "omagents-browser-fixture"\n` +
      `export function apply(ctx) {\n` +
      `  ctx.provide("omagentsPython", { async ensureBaseEnvironment() { return { status: "browser-isolated" } } })\n` +
      `}\n`
  )
  const mcpFixture = path.join(cleanRoot, "local-mcp-server.mjs")
  fs.copyFileSync(
    path.join(ROOT, "packages", "dsh", "test", "fixtures", "stdio-mcp-server.mjs"),
    mcpFixture
  )

  const rows = [
    { id: "omagents-browser-fixture", name: "@omagents/dsh-browser-fixture" },
    ...MCP_NAMES.map((name) => ({
      id: `browser-local-mcp-${name}`,
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        transport: "stdio",
        serverName: name,
        command: process.execPath,
        args: [mcpFixture],
        failOnStartupError: true,
      },
    })),
    { id: "omagents", name: "@omagents/omagents-dsh" },
  ]
  const yaml = `- insert:\n${rows
    .map((row) => {
      const lines = [`  - id: ${yamlString(row.id)}`, `    name: ${yamlString(row.name)}`]
      if (row.config) {
        lines.push("    config:")
        for (const [key, value] of Object.entries(row.config)) {
          if (Array.isArray(value)) {
            lines.push(`      ${key}:`)
            for (const item of value) lines.push(`      - ${yamlString(item)}`)
          } else {
            lines.push(`      ${key}: ${yamlString(value)}`)
          }
        }
      }
      return lines.join("\n")
    })
    .join("\n")}`
  fs.writeFileSync(path.join(profileDirectory, "cordis.patch.yml"), `${yaml}\n`)
}

function installPiHostPeer(hostProject) {
  // Pi provides `typebox` to its extensions through the host runtime. The packed
  // probe imports the extension without a Pi host, so install the same locked peer
  // into the clean host instead of resolving it from this repository.
  const source = path.join(ROOT, "node_modules", "typebox")
  const destination = path.join(hostProject, "node_modules", "typebox")
  assert.equal(fs.existsSync(source), true, "the locked typebox peer must be installed")
  if (!fs.existsSync(destination)) {
    fs.cpSync(source, destination, { recursive: true, dereference: true })
  }
}

export async function prepareCleanRoom({ pack = false, echo = true } = {}) {
  const previousRoot = readPreviousCleanRoot()
  pruneStaleCleanRooms({ keep: previousRoot ? [previousRoot] : [] })
  if (pack || !fs.existsSync(PACK_MANIFEST)) await packAll({ echo })
  const packed = readPackManifest()
  // Verification only: packing and installing never seed the cache. A missing
  // or stale seal fails before any install attempt instead of silently
  // reaching for the network.
  const cache = verifyOfflineCacheSeal({ echo })
  const cleanRoot = createCleanRoomRoot()
  const home = path.join(cleanRoot, "home")
  const hostProject = path.join(cleanRoot, "hosts")
  const dshHome = path.join(cleanRoot, "dsh-home")
  const profileDirectory = path.join(dshHome, "profiles", "web")
  fs.mkdirSync(home, { recursive: true })
  const artifacts = Object.fromEntries(packed.artifacts.map((artifact) => [artifact.id, artifact]))

  writePackage(hostProject, {
    "@omagents/core": tarballDependency(artifacts.core),
    "@omagents/omagents": tarballDependency(artifacts.opencode),
    "@omagents/omagents-codex": tarballDependency(artifacts.codex),
    "@omagents/omagents-pi": tarballDependency(artifacts.pi),
  })
  writePackage(profileDirectory, {
    "@omagents/core": tarballDependency(artifacts.core),
    "@omagents/omagents-dsh": tarballDependency(artifacts.dsh),
    "@deepseek-ai/dsh": DSH_VERSION,
    "@deepseek-ai/cordis-plugin-loader": "1.2.1",
    "@deepseek-ai/dsh-typert-loader": DSH_VERSION,
  })

  if (echo) console.log(`Installing Host tarballs offline in ${hostProject}`)
  const hostInstall = await installOffline(hostProject, home, packed)
  installPiHostPeer(hostProject)
  if (echo) console.log(`Installing DSH tarball and runtime offline in ${profileDirectory}`)
  const dshInstall = await installOffline(profileDirectory, home, packed)
  configureDshProfile(profileDirectory, cleanRoot)

  const installedRoots = Object.fromEntries(
    PACKAGE_WORKSPACES.map(({ id, name }) => {
      const parent = id === "dsh" ? profileDirectory : hostProject
      const packageDirectory = path.join(parent, "node_modules", ...name.split("/"))
      assert.ok(
        fs.existsSync(path.join(packageDirectory, "package.json")),
        `${name} was not installed`
      )
      const realPath = fs.realpathSync(packageDirectory)
      assert.ok(
        realPath.startsWith(`${fs.realpathSync(parent)}${path.sep}`),
        `${name} escaped its clean install`
      )
      assert.ok(!realPath.startsWith(`${ROOT}${path.sep}`), `${name} resolved to repository source`)
      return [id, packageDirectory]
    })
  )
  const clientArtifact = path.join(installedRoots.dsh, "dist", "client.js")
  assert.equal(
    fs.existsSync(clientArtifact),
    true,
    "the packed Client must be built before installation"
  )

  const summary = {
    schemaVersion: 1,
    reused: false,
    packSha256: hash(fs.readFileSync(PACK_MANIFEST)),
    sourceSha256: packed.sourceSha256,
    lockfileSha256: packed.lockfileSha256,
    cleanRoot,
    home,
    hostProject,
    dshHome,
    profileDirectory,
    installedRoots,
    clientArtifact,
    nodeExecPath: process.execPath,
    prepareScriptsRun: hostInstall.prepareScriptsRun + dshInstall.prepareScriptsRun,
    offlineCacheVerified: true,
    offlineCacheDependencies: cache.dependencies,
    offlineCacheTestDependencies: cache.testDependencies,
    offlineCacheCheckedDependencies: cache.checkedDependencies,
    packed,
  }
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
  fs.writeFileSync(CLEAN_ROOM_SUMMARY, `${JSON.stringify(summary, null, 2)}\n`)
  return summary
}

export function readCleanRoom({ current = true } = {}) {
  const summary = JSON.parse(fs.readFileSync(CLEAN_ROOM_SUMMARY, "utf8"))
  for (const directory of [summary.cleanRoot, summary.hostProject, summary.profileDirectory]) {
    if (!fs.existsSync(directory)) throw new Error(`Clean-room directory is missing: ${directory}`)
  }
  if (current) {
    const packed = readPackManifest()
    const problem = cleanRoomProblem(summary, {
      packSha256: hash(fs.readFileSync(PACK_MANIFEST)),
      packedSourceSha256: packed.sourceSha256,
      sourceSha256: computeSourceFingerprint(),
      packedLockfileSha256: packed.lockfileSha256,
      lockfileSha256: computeLockfileFingerprint(),
      nodeExecPath: process.execPath,
    })
    if (problem) throw new Error(problem.message)
  }
  return summary
}

/**
 * Decide whether a recorded clean room still matches reality. Pure and cheap on
 * purpose: the expensive part is packing and installing, so the invalidation
 * rules are testable without a clean room, an offline cache, or a rebuild.
 *
 * Inputs are the already-computed fingerprints; `readCleanRoom` supplies the
 * real ones and the tests supply synthetic ones.
 */
export function cleanRoomProblem(
  summary,
  {
    packSha256,
    packedSourceSha256,
    sourceSha256,
    packedLockfileSha256,
    lockfileSha256,
    nodeExecPath,
  } = {}
) {
  if (summary?.packSha256 !== packSha256) {
    return { code: "pack-stale", message: "The clean-room installation is stale" }
  }
  if (summary?.sourceSha256 !== packedSourceSha256 || summary?.sourceSha256 !== sourceSha256) {
    return {
      code: "source-changed",
      message: "Package source or the pack manifest changed since the clean-room install",
    }
  }
  if (summary?.lockfileSha256 !== packedLockfileSha256) {
    return { code: "pack-lockfile-stale", message: "The pack manifest's dependency lock is stale" }
  }
  if (summary?.lockfileSha256 !== lockfileSha256) {
    return {
      code: "lockfile-changed",
      message: "package-lock.json changed since the clean-room install",
    }
  }
  if (summary?.nodeExecPath !== nodeExecPath) {
    return {
      code: "node-changed",
      message: "The Node.js runtime changed since the clean-room install",
    }
  }
  return undefined
}

export async function ensureCleanRoom(options = {}) {
  try {
    return { ...readCleanRoom(), reused: true }
  } catch {
    return prepareCleanRoom({ ...options, pack: true })
  }
}

export function assertInsideCleanRoom(summary, resolvedPath) {
  const real = fs.realpathSync(resolvedPath)
  const clean = fs.realpathSync(summary.cleanRoot)
  assert.ok(real.startsWith(`${clean}${path.sep}`), `${real} is outside ${clean}`)
  assert.ok(!real.startsWith(`${ROOT}${path.sep}`), `${real} resolves into repository source`)
  return real
}

const CLI_USAGE = "usage: node scripts/packed-harness.js [--seed|--seal-offline]"

const isPackedHarnessCli =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isPackedHarnessCli) {
  const mode = process.argv[2]
  try {
    if (mode === "--seed") {
      await seedOfflineCache({ echo: true })
    } else if (mode === "--seal-offline") {
      refreshOfflineCacheSeal({ echo: true })
    } else {
      console.error(CLI_USAGE)
      process.exitCode = 1
    }
  } catch (error) {
    console.error(error.stack || error.message)
    process.exitCode = 1
  }
}
