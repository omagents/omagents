import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"

import { platformPath } from "@omagents/core"

import { buildGitEnvironment, runProcess as defaultRunProcess } from "./file-history-process.js"

export const FILE_HISTORY_UNTRACKED_MAX_BYTES = 5 * 1024 * 1024
export const FILE_HISTORY_UNTRACKED_MAX_FILES = 10_000
const ZERO_SHA = "0000000000000000000000000000000000000000"
const TRANSIENT_REPLACE_CODES = new Set(["EACCES", "EPERM", "EBUSY", "EAGAIN"])

export class FileHistoryError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = "FileHistoryError"
    this.code = code
  }
}

export function hashSessionKey(sessionId) {
  return createHash("sha256").update(String(sessionId), "utf8").digest("hex")
}

function sha256Bytes(value) {
  return createHash("sha256").update(value).digest("hex")
}

function sha256(text) {
  return sha256Bytes(Buffer.from(String(text), "utf8"))
}

function decode(buffer) {
  return buffer.toString("utf8").trim()
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function replaceWithRetry(source, target, { attempts = 20 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fs.rename(source, target)
    } catch (error) {
      if (attempt >= attempts || !TRANSIENT_REPLACE_CODES.has(error?.code)) throw error
      await delay(Math.min(25 * 2 ** (attempt - 1), 100))
    }
  }
}

function toNative(root, relativePath, path) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new FileHistoryError("ERR_PI_FILE_HISTORY_PATH", "empty snapshot path")
  }
  const parts = relativePath.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new FileHistoryError("ERR_PI_FILE_HISTORY_PATH", `unsafe snapshot path: ${relativePath}`)
  }
  return path.join(root, ...parts)
}

function relativeInside(root, candidate, path) {
  const relative = path.relative(root, candidate)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

async function canonicalizePath(target, path) {
  const fallback = path.resolve(target)
  let current = fallback
  const suffix = []
  for (;;) {
    try {
      const canonical = await fs.realpath(current)
      return suffix.length > 0 ? path.join(canonical, ...suffix.reverse()) : canonical
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return fallback
      const parent = path.dirname(current)
      if (parent === current) return fallback
      suffix.push(path.basename(current))
      current = parent
    }
  }
}

async function fsyncDirectorySafe(directory) {
  let handle
  try {
    handle = await fs.open(directory, "r")
    await handle.sync()
  } catch {
    // Directory fsync is best-effort on Windows and some filesystems.
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw new FileHistoryError(
      "ERR_PI_FILE_HISTORY_STORE",
      `unreadable store file: ${error.message}`
    )
  }
}

async function assertSafeAncestors(root, relativePath, path) {
  const parts = relativePath.split("/")
  let current = root
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index])
    let stats
    try {
      stats = await fs.lstat(current)
    } catch (error) {
      if (error?.code === "ENOENT") return
      throw error
    }
    if (stats.isSymbolicLink()) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_PATH",
        `refusing to traverse symlink directory: ${relativePath}`
      )
    }
    if (!stats.isDirectory()) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_PATH",
        `path ancestor is not a directory: ${relativePath}`
      )
    }
  }
}

async function removeEmptyParents(root, nativePath, path) {
  let directory = path.dirname(nativePath)
  while (directory !== root && relativeInside(root, directory, path)) {
    try {
      await fs.rmdir(directory)
    } catch {
      break
    }
    directory = path.dirname(directory)
  }
}

function parseIndexInfo(stdout) {
  const entries = new Map()
  for (const record of stdout.split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const [mode, sha, stage] = record.slice(0, tab).split(/\s+/)
    const entryPath = record.slice(tab + 1)
    if (!mode || !sha || !entryPath) continue
    if (mode === "160000") {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_UNSUPPORTED",
        `submodule paths are unsupported: ${entryPath}`
      )
    }
    if (stage === "0" || !entries.has(entryPath)) entries.set(entryPath, { mode, sha })
  }
  return entries
}

function parseDiff(stdout) {
  const fields = stdout.split("\0")
  const changes = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index]
    const entryPath = fields[index + 1]
    if (!status || !entryPath) continue
    if (status === "D") changes.push({ path: entryPath, kind: "delete" })
    else if (status === "T") changes.push({ path: entryPath, kind: "replace" })
    else changes.push({ path: entryPath, kind: "write" })
  }
  return changes
}

export async function openFileHistoryStore({
  configDir,
  cwd,
  env = process.env,
  platform = process.platform,
  runProcess = defaultRunProcess,
  clock = () => new Date(),
  readOnly = false,
  sessionDirectories = [],
  sessionFiles = [],
} = {}) {
  const path = platformPath(platform)
  const baseEnv = buildGitEnvironment(env, platform)
  const longPathArgs = platform === "win32" ? ["-c", "core.longpaths=true"] : []
  const raw = (args, options = {}) =>
    runProcess("git", [...longPathArgs, ...args], {
      cwd: options.cwd ?? cwd,
      env: { ...baseEnv, ...(options.env ?? {}) },
      input: options.input,
      timeoutMs: options.timeoutMs ?? 60000,
      maxBuffer: options.maxBuffer,
      signal: options.signal,
    })

  const topResult = await raw(["rev-parse", "--show-toplevel"])
  if (topResult.code !== 0) {
    throw new FileHistoryError(
      "ERR_PI_FILE_HISTORY_UNSUPPORTED",
      decode(topResult.stderr) || "not a Git worktree"
    )
  }
  const top = await fs.realpath(decode(topResult.stdout))
  const canonicalConfigDir = await canonicalizePath(configDir, path)
  const workspaceId = sha256(`omagents-pi-file-history-v1\0${top}`)
  const candidateStoreRoot = path.join(canonicalConfigDir, "omagents", "file-history", workspaceId)
  if (!readOnly) await fs.mkdir(candidateStoreRoot, { recursive: true, mode: 0o700 })
  const storeRoot = await canonicalizePath(candidateStoreRoot, path)
  const workspaceFile = path.join(storeRoot, "workspace.json")
  const snapshotDir = path.join(storeRoot, "snapshot.git")
  const tmpDir = path.join(storeRoot, "tmp")
  const operationsDir = path.join(storeRoot, "operations")
  const sessionsDir = path.join(storeRoot, "sessions")
  const locksDir = path.join(storeRoot, "locks")

  async function writeJsonAtomic(file, value) {
    if (readOnly) throw new FileHistoryError("ERR_PI_FILE_HISTORY_STORE", "store is read-only")
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    const handle = await fs.open(temporary, "wx", 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await replaceWithRetry(temporary, file)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {})
      throw error
    }
    await fsyncDirectorySafe(path.dirname(file))
  }

  async function createWorkspaceExclusive(value) {
    const temporary = `${workspaceFile}.${process.pid}.${randomUUID()}.tmp`
    const handle = await fs.open(temporary, "wx", 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8")
      await handle.sync()
      await handle.close()
      try {
        await fs.link(temporary, workspaceFile)
      } catch (error) {
        if (error?.code !== "EEXIST") throw error
      }
    } finally {
      await handle.close().catch(() => {})
      await fs.rm(temporary, { force: true }).catch(() => {})
    }
  }

  let workspace = await readJson(workspaceFile)
  if (!workspace) {
    if (readOnly) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_UNSUPPORTED",
        "file-history store is not initialized"
      )
    }
    await createWorkspaceExclusive({
      schemaVersion: 1,
      workspaceRoot: top,
      storeId: randomUUID(),
      createdAt: clock().toISOString(),
    })
    workspace = await readJson(workspaceFile)
  }
  if (
    !workspace ||
    workspace.schemaVersion !== 1 ||
    workspace.workspaceRoot !== top ||
    typeof workspace.storeId !== "string"
  ) {
    throw new FileHistoryError(
      "ERR_PI_FILE_HISTORY_UNSUPPORTED",
      "file-history store identity does not match this worktree"
    )
  }

  if (!readOnly) {
    for (const directory of [tmpDir, operationsDir, sessionsDir, locksDir]) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    }
  }
  const gitDirExists = await fs
    .stat(snapshotDir)
    .then((stats) => stats.isDirectory())
    .catch(() => false)
  if (!gitDirExists) {
    if (readOnly) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_UNSUPPORTED",
        "private snapshot store is missing"
      )
    }
    const init = await raw(["init", "--bare", snapshotDir], { cwd: storeRoot })
    if (init.code !== 0) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_STORE",
        decode(init.stderr) || "failed to initialize private snapshot store"
      )
    }
  }

  const gitDir = `--git-dir=${snapshotDir}`
  const workTree = `--work-tree=${top}`
  const git = (args, options = {}) =>
    raw([gitDir, ...(options.bare ? [] : [workTree]), ...args], {
      ...options,
      cwd: options.cwd ?? top,
    })
  const gitChecked = async (args, options = {}) => {
    const result = await git(args, options)
    if (result.code !== 0) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_GIT",
        decode(result.stderr) || `git ${args[0]} failed`
      )
    }
    return result
  }
  if (!readOnly) {
    for (const [key, value] of [
      ["gc.auto", "0"],
      ["gc.autoDetach", "false"],
    ]) {
      await gitChecked(["config", key, value])
    }
    if (platform === "win32") await gitChecked(["config", "core.longpaths", "true"])
    const fsyncAll = await git(["config", "core.fsync", "all"])
    if (fsyncAll.code !== 0) await gitChecked(["config", "core.fsyncObjectFiles", "true"])
  }

  const excludedRoots = [
    storeRoot,
    await canonicalizePath(path.join(canonicalConfigDir, "sessions"), path),
    ...(await Promise.all(
      sessionDirectories.map((directory) => canonicalizePath(directory, path))
    )),
  ]
    .filter((directory) => relativeInside(top, directory, path))
    .map((directory) => path.relative(top, directory).split(path.sep).join("/"))
    .filter((relative) => relative && relative !== ".")
  const excludedFiles = (
    await Promise.all(sessionFiles.map((file) => canonicalizePath(file, path)))
  )
    .filter((file) => relativeInside(top, file, path))
    .map((file) => path.relative(top, file).split(path.sep).join("/"))
  function isExcludedPath(relativePath) {
    if (excludedFiles.includes(relativePath)) return true
    return excludedRoots.some(
      (root) => relativePath === root || relativePath.startsWith(`${root}/`)
    )
  }

  const commitsFile = path.join(storeRoot, "commits.json")
  let commitByTree
  async function existingCommitForTree(tree) {
    if (!commitByTree) {
      const stored = (await readJson(commitsFile)) ?? {}
      commitByTree = new Map(Object.entries(stored))
      const result = await git(["log", "--all", "--format=%H %T"])
      if (result.code === 0) {
        for (const line of decode(result.stdout).split("\n").filter(Boolean)) {
          const [commit, commitTree] = line.split(" ")
          if (commit && commitTree && !commitByTree.has(commitTree))
            commitByTree.set(commitTree, commit)
        }
      }
    }
    return commitByTree.get(tree)
  }

  async function ensureSnapshotCommit(tree, message = "omagents file-history snapshot") {
    const existing = await existingCommitForTree(tree)
    if (existing) return existing
    const result = await gitChecked(["commit-tree", "--no-gpg-sign", tree, "-m", message])
    const commit = decode(result.stdout)
    commitByTree.set(tree, commit)
    if (!readOnly) await writeJsonAtomic(commitsFile, Object.fromEntries(commitByTree))
    return commit
  }

  async function capture() {
    if (readOnly) throw new FileHistoryError("ERR_PI_FILE_HISTORY_STORE", "store is read-only")
    const stageResult = await raw(["ls-files", "-z", "--cached", "--stage"], { cwd: top })
    if (stageResult.code !== 0) {
      throw new FileHistoryError("ERR_PI_FILE_HISTORY_CAPTURE", decode(stageResult.stderr))
    }
    const tracked = parseIndexInfo(stageResult.stdout.toString("utf8"))
    const othersResult = await raw(["ls-files", "-z", "--others", "--exclude-standard"], {
      cwd: top,
    })
    if (othersResult.code !== 0) {
      throw new FileHistoryError("ERR_PI_FILE_HISTORY_CAPTURE", decode(othersResult.stderr))
    }
    const untracked = othersResult.stdout.toString("utf8").split("\0").filter(Boolean)
    if (untracked.length > FILE_HISTORY_UNTRACKED_MAX_FILES) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_CAPTURE",
        `untracked file count ${untracked.length} exceeds ${FILE_HISTORY_UNTRACKED_MAX_FILES}`
      )
    }

    const regular = []
    const indexEntries = []
    const seen = new Set()
    const includePath = async (relativePath, trackedMode) => {
      if (seen.has(relativePath) || isExcludedPath(relativePath)) return
      if (relativePath.endsWith("/")) {
        throw new FileHistoryError(
          "ERR_PI_FILE_HISTORY_UNSUPPORTED",
          `nested Git repository is unsupported: ${relativePath}`
        )
      }
      const parts = relativePath.split("/")
      if (parts.includes(".git")) {
        throw new FileHistoryError(
          "ERR_PI_FILE_HISTORY_UNSUPPORTED",
          `nested Git repository is unsupported: ${relativePath}`
        )
      }
      const native = toNative(top, relativePath, path)
      let stats
      try {
        stats = await fs.lstat(native)
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return
        throw error
      }
      seen.add(relativePath)
      if (stats.isSymbolicLink()) {
        const content = Buffer.from(await fs.readlink(native), "utf8")
        const blob = await gitChecked(["hash-object", "-w", "--no-filters", "--stdin"], {
          input: content,
        })
        indexEntries.push({ mode: "120000", sha: decode(blob.stdout), path: relativePath })
        return
      }
      if (stats.isFile()) {
        if (!trackedMode && stats.size > FILE_HISTORY_UNTRACKED_MAX_BYTES) return
        const mode =
          platform === "win32"
            ? trackedMode === "100755"
              ? "100755"
              : "100644"
            : stats.mode & 0o111
              ? "100755"
              : "100644"
        regular.push({ native, relativePath, mode })
        return
      }
      if (stats.isDirectory()) {
        throw new FileHistoryError(
          "ERR_PI_FILE_HISTORY_UNSUPPORTED",
          `nested directory repository is unsupported: ${relativePath}`
        )
      }
    }

    for (const [relativePath, entry] of tracked) await includePath(relativePath, entry.mode)
    for (const relativePath of untracked) await includePath(relativePath, null)

    for (let start = 0; start < regular.length; start += 100) {
      const batch = regular.slice(start, start + 100)
      const ordinary = batch.filter((entry) => !entry.native.includes("\n"))
      const special = batch.filter((entry) => entry.native.includes("\n"))
      if (ordinary.length > 0) {
        const result = await gitChecked(["hash-object", "-w", "--no-filters", "--stdin-paths"], {
          input: Buffer.from(`${ordinary.map((entry) => entry.native).join("\n")}\n`, "utf8"),
          maxBuffer: 64 * 1024 * 1024,
        })
        const hashes = decode(result.stdout).split("\n").filter(Boolean)
        if (hashes.length !== ordinary.length) {
          throw new FileHistoryError("ERR_PI_FILE_HISTORY_CAPTURE", "blob hash count mismatch")
        }
        ordinary.forEach((entry, index) => {
          indexEntries.push({ mode: entry.mode, sha: hashes[index], path: entry.relativePath })
        })
      }
      for (const entry of special) {
        const content = await fs.readFile(entry.native)
        const result = await gitChecked(["hash-object", "-w", "--no-filters", "--stdin"], {
          input: content,
        })
        indexEntries.push({
          mode: entry.mode,
          sha: decode(result.stdout),
          path: entry.relativePath,
        })
      }
    }

    const tempIndex = path.join(tmpDir, `index-${randomUUID()}`)
    try {
      const lines = indexEntries
        .map((entry) => `${entry.mode} ${entry.sha} 0\t${entry.path}\0`)
        .join("")
      await gitChecked(["update-index", "-z", "--index-info"], {
        env: { GIT_INDEX_FILE: tempIndex },
        input: Buffer.from(lines, "utf8"),
      })
      const treeResult = await gitChecked(["write-tree"], { env: { GIT_INDEX_FILE: tempIndex } })
      const tree = decode(treeResult.stdout)
      const commit = await ensureSnapshotCommit(tree)
      return { commit, tree, commitDate: Math.floor(clock().getTime() / 1000) }
    } finally {
      await fs.rm(tempIndex, { force: true }).catch(() => {})
    }
  }

  async function commitExists(commit) {
    if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/i.test(commit)) return false
    const result = await git(["cat-file", "-e", `${commit}^{commit}`])
    return result.code === 0
  }

  async function treeOf(commit) {
    if (!(await commitExists(commit))) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        `snapshot object is unavailable: ${commit}`
      )
    }
    const result = await gitChecked(["rev-parse", `${commit}^{tree}`])
    return decode(result.stdout)
  }

  async function diff(from, to) {
    if (!(await commitExists(from)) || !(await commitExists(to))) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        "snapshot diff input is unavailable"
      )
    }
    const result = await gitChecked([
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      "--name-status",
      from,
      to,
    ])
    return parseDiff(result.stdout.toString("utf8"))
  }

  async function readBlob(commit, relativePath) {
    if (!(await commitExists(commit))) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE",
        "snapshot object is unavailable"
      )
    }
    const listing = await gitChecked([
      "--literal-pathspecs",
      "ls-tree",
      "-z",
      commit,
      "--",
      relativePath,
    ])
    const record = listing.stdout.toString("utf8").split("\0").find(Boolean)
    if (!record) {
      throw new FileHistoryError("ERR_PI_FILE_HISTORY_GIT", `missing tree entry ${relativePath}`)
    }
    const tab = record.indexOf("\t")
    const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
    if (type !== "blob" || !sha) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_GIT",
        `unsupported tree entry ${relativePath}`
      )
    }
    const blob = await gitChecked(["cat-file", "blob", sha], { maxBuffer: 64 * 1024 * 1024 })
    return { mode, data: blob.stdout }
  }

  function planFromChanges(changes) {
    const writes = []
    const deletes = []
    for (const change of changes) {
      if (change.kind === "delete") deletes.push(change.path)
      else if (change.kind === "replace") {
        deletes.push(change.path)
        writes.push(change.path)
      } else writes.push(change.path)
    }
    return { writes, deletes }
  }

  async function hashFile(native) {
    try {
      const stats = await fs.lstat(native)
      if (stats.isSymbolicLink()) return sha256Bytes(Buffer.from(await fs.readlink(native), "utf8"))
      if (!stats.isFile()) return null
      return sha256Bytes(await fs.readFile(native))
    } catch {
      return null
    }
  }

  async function assertManagedPath(relativePath) {
    if (isExcludedPath(relativePath)) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_EXCLUDED",
        `excluded path collides with restore: ${relativePath}`
      )
    }
    await assertSafeAncestors(top, relativePath, path)
    const native = toNative(top, relativePath, path)
    const stats = await fs.lstat(native).catch(() => null)
    if (!stats) return
    if (!stats.isFile() && !stats.isSymbolicLink() && !stats.isDirectory()) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_EXCLUDED",
        `special file collides with restore: ${relativePath}`
      )
    }
    if (stats.isFile() && stats.size > FILE_HISTORY_UNTRACKED_MAX_BYTES) {
      const tracked = await raw(
        ["--literal-pathspecs", "ls-files", "-z", "--cached", "--", relativePath],
        { cwd: top }
      )
      if (!tracked.stdout.toString("utf8").includes("\0")) {
        throw new FileHistoryError(
          "ERR_PI_FILE_HISTORY_EXCLUDED",
          `oversized untracked path collides with restore: ${relativePath}`
        )
      }
    }
    const ignored = await raw(["check-ignore", "-z", "--stdin"], {
      cwd: top,
      input: Buffer.from(`${relativePath}\0`, "utf8"),
    })
    if (ignored.stdout.toString("utf8").includes(relativePath)) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_EXCLUDED",
        `ignored path collides with restore: ${relativePath}`
      )
    }
  }

  async function applyRestore({ targetCommit, currentCommit, deletes, writes, onPath }) {
    const plannedDeletes = Array.isArray(deletes) ? deletes : []
    const plannedWrites = Array.isArray(writes) ? writes : []
    for (const relativePath of plannedDeletes) {
      await assertManagedPath(relativePath)
      const native = toNative(top, relativePath, path)
      const stats = await fs.lstat(native).catch(() => null)
      if (!stats) continue
      if (stats.isDirectory() && !stats.isSymbolicLink()) await fs.rmdir(native)
      else await fs.rm(native, { force: true })
      await removeEmptyParents(top, native, path)
      await onPath?.({ kind: "delete", path: relativePath, sha256: null })
    }
    for (const relativePath of plannedWrites) {
      await assertManagedPath(relativePath)
      const native = toNative(top, relativePath, path)
      const existing = await fs.lstat(native).catch(() => null)
      if (existing?.isDirectory() && !existing.isSymbolicLink()) {
        throw new FileHistoryError(
          "ERR_PI_FILE_HISTORY_RESTORE",
          `cannot replace nonempty directory with file: ${relativePath}`
        )
      }
      const { mode, data } = await readBlob(targetCommit, relativePath)
      await fs.mkdir(path.dirname(native), { recursive: true })
      if (existing?.isSymbolicLink()) await fs.rm(native, { force: true })
      if (mode === "120000") {
        const temporary = `${native}.omagents-${randomUUID()}.tmp`
        try {
          await fs.symlink(data.toString("utf8"), temporary)
          await replaceWithRetry(temporary, native)
        } finally {
          await fs.rm(temporary, { force: true }).catch(() => {})
        }
      } else {
        const temporary = `${native}.omagents-${randomUUID()}.tmp`
        try {
          const handle = await fs.open(temporary, "wx", mode === "100755" ? 0o755 : 0o644)
          try {
            await handle.writeFile(data)
            await handle.sync()
          } finally {
            await handle.close()
          }
          await replaceWithRetry(temporary, native)
          if (mode === "100755") await fs.chmod(native, 0o755).catch(() => {})
        } finally {
          await fs.rm(temporary, { force: true }).catch(() => {})
        }
      }
      await onPath?.({ kind: "write", path: relativePath, sha256: sha256Bytes(data) })
    }
    void currentCommit
  }

  async function restoreTree(targetCommit) {
    const current = await capture()
    const changes = await diff(current.commit, targetCommit)
    const plan = planFromChanges(changes)
    await applyRestore({ targetCommit, currentCommit: current.commit, ...plan })
    const verified = await capture()
    if (verified.tree !== (await treeOf(targetCommit))) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_RESTORE",
        "restored worktree does not match target snapshot"
      )
    }
    return { beforeCommit: current.commit, ...plan }
  }

  function bindingRef(sessionKey, bindingId) {
    return `refs/omagents/bindings/${sessionKey}/${bindingId}`
  }
  function operationRef(operationId, slot) {
    return `refs/omagents/operations/${operationId}/${slot}`
  }

  async function pinRef(ref, commit) {
    const result = await git(["update-ref", ref, commit, ZERO_SHA])
    if (result.code === 0) return
    const existing = await git(["rev-parse", "--verify", ref])
    if (existing.code !== 0 || decode(existing.stdout) !== commit) {
      throw new FileHistoryError(
        "ERR_PI_FILE_HISTORY_GIT",
        decode(result.stderr) || "ref CAS failed"
      )
    }
  }
  async function deleteRef(ref) {
    const result = await git(["update-ref", "-d", ref])
    return result.code === 0
  }
  async function listRefs(prefix = "refs/") {
    const result = await gitChecked([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(committerdate:unix)",
      prefix,
    ])
    return result.stdout
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [ref, commit, date] = line.split(" ")
        return { ref, commit, date: Number(date) || 0 }
      })
  }
  async function pinBinding(sessionKey, bindingId, commit) {
    const ref = bindingRef(sessionKey, bindingId)
    await pinRef(ref, commit)
    return ref
  }
  async function gc({ prune = "24.hours.ago" } = {}) {
    const refs = await listRefs()
    for (const ref of refs) {
      if (ref.ref.startsWith("refs/omagents/operations/")) {
        throw new FileHistoryError(
          "ERR_PI_FILE_HISTORY_GC",
          `unresolved operation ref blocks GC: ${ref.ref}`
        )
      }
      if (!ref.ref.startsWith("refs/omagents/bindings/")) {
        throw new FileHistoryError("ERR_PI_FILE_HISTORY_GC", `unexpected ref blocks GC: ${ref.ref}`)
      }
    }
    return { refs, gc: () => gitChecked(["gc", `--prune=${prune}`]) }
  }

  return {
    workspace,
    workspaceId,
    workspaceRoot: top,
    storeRoot,
    snapshotDir,
    tmpDir,
    operationsDir,
    sessionsDir,
    locksDir,
    path,
    git,
    gitChecked,
    raw,
    capture,
    treeOf,
    commitExists,
    diff,
    planFromChanges,
    readBlob,
    applyRestore,
    restoreTree,
    bindingRef,
    operationRef,
    pinRef,
    deleteRef,
    listRefs,
    pinBinding,
    gc,
    clock,
    nowSeconds: () => Math.floor(clock().getTime() / 1000),
    readJson: (file) => readJson(file),
    writeJsonAtomic,
    assertSafeAncestors: (relativePath) => assertSafeAncestors(top, relativePath, path),
    assertManagedPath,
    isExcludedPath,
    toNative: (relativePath) => toNative(top, relativePath, path),
    hashFile,
    sha256,
    pathDir: (file) => path.dirname(file),
    readOnly,
  }
}
