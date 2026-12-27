import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import { test } from "node:test"

import { platformPath } from "@omagents/core"

import { removePiTempProfile } from "./remove-temp-profile.js"

import {
  FILE_HISTORY_UNTRACKED_MAX_BYTES,
  hashSessionKey,
  openFileHistoryStore,
} from "../src/file-history-git.js"
import { buildGitEnvironment, runProcess } from "../src/file-history-process.js"

const path = platformPath(process.platform)

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => removePiTempProfile(dir))
  return dir
}

function git(cwd, args, env = buildGitEnvironment(process.env, process.platform)) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

function initRepo(t) {
  const root = tempDir(t, "omagents-fh-git-")
  const repo = path.join(root, "repo")
  const configDir = path.join(root, "config")
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(configDir, { recursive: true })
  git(repo, ["init", "-q"])
  fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.log\n")
  fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "info-ignored.log\n")
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n")
  git(repo, ["add", ".gitignore", "a.txt"])
  git(repo, ["commit", "-qm", "initial"])
  return { root, repo, configDir }
}

test("process wrapper sanitizes Git environment and preserves raw stdin/stdout", async () => {
  const env = buildGitEnvironment(
    {
      PATH: process.env.PATH,
      GIT_DIR: "/evil/repo.git",
      GIT_INDEX_FILE: "/evil/index",
      GIT_CONFIG_PARAMETERS: "bad",
      NODE_OPTIONS: "--require /tmp/inject.js",
      SAFE_VALUE: "kept-out",
    },
    process.platform
  )
  assert.equal(env.GIT_DIR, undefined)
  assert.equal(env.GIT_INDEX_FILE, undefined)
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1")
  assert.equal(env.GIT_TERMINAL_PROMPT, "0")

  const result = await runProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    env: { PATH: process.env.PATH, NODE_OPTIONS: "" },
    input: Buffer.from([0, 255, 1, 10]),
  })
  assert.equal(result.code, 0)
  assert.deepEqual([...result.stdout], [0, 255, 1, 10])
})

test("private snapshot store is self-contained, filtered, and leaves the user repo untouched", async (t) => {
  const { repo, configDir } = initRepo(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const headBefore = git(repo, ["rev-parse", "HEAD"])
  const refsBefore = git(repo, ["for-each-ref"])
  fs.writeFileSync(path.join(repo, "staged.txt"), "staged\n")
  git(repo, ["add", "staged.txt"])
  const statusBefore = git(repo, ["status", "--porcelain"])

  const first = await store.capture()
  assert.match(first.commit, /^[0-9a-f]{40}$/)
  assert.ok(fs.existsSync(store.snapshotDir))
  assert.doesNotMatch(fs.readFileSync(path.join(store.snapshotDir, "config"), "utf8"), /alternates/)

  fs.writeFileSync(path.join(repo, "a.txt"), "two\r\n")
  fs.writeFileSync(path.join(repo, "new.txt"), "new\n")
  fs.writeFileSync(path.join(repo, "ignored.log"), "ignored\n")
  fs.writeFileSync(path.join(repo, "info-ignored.log"), "ignored too\n")
  fs.writeFileSync(
    path.join(repo, "large.bin"),
    Buffer.alloc(FILE_HISTORY_UNTRACKED_MAX_BYTES + 1, 7)
  )
  const second = await store.capture()
  const changes = await store.diff(first.commit, second.commit)
  assert.ok(changes.some((change) => change.path === "a.txt"))
  assert.ok(changes.some((change) => change.path === "new.txt"))
  assert.ok(!changes.some((change) => change.path === "ignored.log"))
  assert.ok(!changes.some((change) => change.path === "info-ignored.log"))
  assert.ok(!changes.some((change) => change.path === "large.bin"))

  await store.restoreTree(first.commit)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
  assert.equal(fs.existsSync(path.join(repo, "new.txt")), false)
  assert.equal(fs.readFileSync(path.join(repo, "ignored.log"), "utf8"), "ignored\n")
  assert.equal(fs.readFileSync(path.join(repo, "info-ignored.log"), "utf8"), "ignored too\n")
  assert.equal(fs.statSync(path.join(repo, "large.bin")).size, FILE_HISTORY_UNTRACKED_MAX_BYTES + 1)
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore)
  assert.equal(git(repo, ["for-each-ref"]), refsBefore)
  assert.doesNotMatch(git(repo, ["status", "--porcelain"]), /new\.txt/)
  assert.match(git(repo, ["status", "--porcelain"]), /staged\.txt/)
  assert.ok(statusBefore.includes("staged.txt"))

  const privateCheck = spawnSync(
    "git",
    ["--git-dir", store.snapshotDir, "fsck", "--full", "--no-progress"],
    {
      env: buildGitEnvironment(process.env, process.platform),
      encoding: "utf8",
    }
  )
  assert.equal(privateCheck.status, 0, privateCheck.stderr)

  const key = hashSessionKey("rel..1")
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.notEqual(hashSessionKey("TaskA"), hashSessionKey("taska"))
  await store.pinBinding(key, "binding-1", first.commit)
  const refs = await store.listRefs()
  assert.ok(refs.some((ref) => ref.ref === `refs/omagents/bindings/${key}/binding-1`))
})

test("restore handles deletions and rejects symlink traversal", async (t) => {
  const { repo, configDir } = initRepo(t)
  fs.mkdirSync(path.join(repo, "nested"))
  fs.writeFileSync(path.join(repo, "nested", "one.txt"), "one\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-qm", "nested"])
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const first = await store.capture()

  fs.rmSync(path.join(repo, "nested"), { recursive: true, force: true })
  fs.writeFileSync(path.join(repo, "nested"), "now a file\n")
  const second = await store.capture()
  await store.restoreTree(first.commit)
  assert.equal(fs.readFileSync(path.join(repo, "nested", "one.txt"), "utf8"), "one\n")

  fs.rmSync(path.join(repo, "nested"), { recursive: true, force: true })
  const outside = path.join(path.dirname(repo), "outside")
  fs.mkdirSync(outside, { recursive: true })
  fs.symlinkSync(outside, path.join(repo, "nested"))
  await assert.rejects(
    () =>
      store.applyRestore({
        targetCommit: first.commit,
        currentCommit: second.commit,
        deletes: [],
        writes: ["nested/one.txt"],
      }),
    (error) => error.code === "ERR_PI_FILE_HISTORY_PATH"
  )
})

test("worktree session directories and private store are excluded, and collisions fail closed", async (t) => {
  const { repo } = initRepo(t)
  const configDir = path.join(repo, ".pi-agent")
  const sessionDir = path.join(configDir, "sessions")
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, "active.jsonl"), "{}\n")
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    sessionDirectories: [sessionDir],
    sessionFiles: [path.join(sessionDir, "active.jsonl")],
  })
  const snapshot = await store.capture()
  const changes = await store.diff(snapshot.commit, snapshot.commit)
  assert.equal(changes.length, 0)
  assert.equal(
    store.isExcludedPath(
      path.relative(store.workspaceRoot, store.storeRoot).split(path.sep).join("/")
    ),
    true
  )
  assert.equal(store.isExcludedPath(".pi-agent/sessions/active.jsonl"), true)
  await assert.rejects(
    () =>
      store.applyRestore({
        targetCommit: snapshot.commit,
        currentCommit: snapshot.commit,
        deletes: [],
        writes: [".pi-agent/sessions/active.jsonl"],
      }),
    (error) => error.code === "ERR_PI_FILE_HISTORY_EXCLUDED"
  )
})

test("ignored, oversized, and special existing paths are never overwritten", async (t) => {
  const { repo, configDir } = initRepo(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  fs.writeFileSync(path.join(repo, "ignored.log"), "user data\n")
  const snapshot = await store.capture()
  await assert.rejects(
    () =>
      store.applyRestore({
        targetCommit: snapshot.commit,
        currentCommit: snapshot.commit,
        deletes: [],
        writes: ["ignored.log"],
      }),
    (error) => error.code === "ERR_PI_FILE_HISTORY_EXCLUDED"
  )
})

test("tracked mode changes, identical-tree dedup, and unchanged mtime are preserved", async (t) => {
  const { repo, configDir } = initRepo(t)
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n")
  git(repo, ["add", "b.txt"])
  git(repo, ["commit", "-qm", "b"])
  fs.chmodSync(path.join(repo, "a.txt"), 0o755)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const executable = await store.capture()
  assert.equal(
    (await store.readBlob(executable.commit, "a.txt")).mode,
    process.platform === "win32" ? "100644" : "100755"
  )
  fs.chmodSync(path.join(repo, "a.txt"), 0o644)
  const nonExecutable = await store.capture()
  assert.equal((await store.readBlob(nonExecutable.commit, "a.txt")).mode, "100644")
  const sameAgain = await store.capture()
  assert.equal(sameAgain.commit, nonExecutable.commit)

  const beforeMtime = fs.statSync(path.join(repo, "b.txt")).mtimeMs
  await new Promise((resolve) => setTimeout(resolve, 20))
  await store.restoreTree(executable.commit)
  assert.equal(fs.statSync(path.join(repo, "b.txt")).mtimeMs, beforeMtime)
  const reopened = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const afterReopen = await reopened.capture()
  assert.equal(afterReopen.commit, executable.commit)
})

test("case-only rename, special filenames, raw filters, and CRLF bytes survive snapshot and restore", async (t) => {
  const { repo, configDir } = initRepo(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=custom\n")
  const filter = "custom-clean-$$$"
  git(repo, ["config", "filter.custom.clean", `sh -c 'echo ${filter} >> .git/filter-marker; cat'`])
  git(repo, ["config", "filter.custom.smudge", "cat"])
  const first = await store.capture()

  fs.writeFileSync(path.join(repo, "Foo.txt"), "case\n")
  const special =
    process.platform === "win32"
      ? ["space name.txt", "unicodé-文件.txt", "quote'.txt", "glob[x].txt"]
      : [
          "space name.txt",
          "unicodé-文件.txt",
          "quote'.txt",
          "glob*?[x].txt",
          "back\\slash.txt",
          "line\nbreak.txt",
        ]
  for (const name of special) fs.writeFileSync(path.join(repo, name), `${name}\r\n`)
  const second = await store.capture()
  for (const name of special) {
    const blob = await store.readBlob(second.commit, name)
    assert.equal(blob.data.toString("utf8"), `${name}\r\n`)
  }
  assert.equal(fs.existsSync(path.join(repo, ".git", "filter-marker")), false)

  await store.restoreTree(first.commit)
  for (const name of special) assert.equal(fs.existsSync(path.join(repo, name)), false)
  fs.writeFileSync(path.join(repo, "Foo.txt"), "case\n")
  await store.capture()
  if (process.platform !== "win32" && process.platform !== "darwin") {
    fs.renameSync(path.join(repo, "Foo.txt"), path.join(repo, "foo.txt"))
    await store.capture()
    await store.restoreTree(first.commit)
    assert.equal(fs.existsSync(path.join(repo, "Foo.txt")), false)
  }
})

test("untracked cap, nested repositories, and gitlinks fail closed with typed errors", async (t) => {
  const { repo, configDir } = initRepo(t)
  const delegate = (await import("../src/file-history-process.js")).runProcess
  const paths = Array.from({ length: 10_001 }, (_, index) => `bulk/${index}.txt`)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    runProcess: async (command, args, options) => {
      if (args.includes("--others")) {
        return {
          code: 0,
          stdout: Buffer.from(`${paths.join("\0")}\0`),
          stderr: Buffer.alloc(0),
          killed: false,
          truncated: false,
        }
      }
      if (args.includes("--cached") && args.includes("--stage")) {
        return {
          code: 0,
          stdout: Buffer.from(`160000 deadbeef 0\tsubmodule\0`),
          stderr: Buffer.alloc(0),
          killed: false,
          truncated: false,
        }
      }
      return delegate(command, args, options)
    },
  })
  await assert.rejects(
    () => store.capture(),
    (error) =>
      error.code === "ERR_PI_FILE_HISTORY_UNSUPPORTED" ||
      error.code === "ERR_PI_FILE_HISTORY_CAPTURE"
  )

  const nestedStore = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  fs.mkdirSync(path.join(repo, "nested"), { recursive: true })
  git(path.join(repo, "nested"), ["init", "-q"])
  fs.writeFileSync(path.join(repo, "nested", "file.txt"), "nested\n")
  await assert.rejects(
    () => nestedStore.capture(),
    (error) => error.code === "ERR_PI_FILE_HISTORY_UNSUPPORTED"
  )
})

test("read-only open does not create or rewrite store state", async (t) => {
  const { repo, configDir } = initRepo(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const configBefore = fs.readFileSync(path.join(store.snapshotDir, "config"), "utf8")
  const workspaceBefore = fs.readFileSync(path.join(store.storeRoot, "workspace.json"), "utf8")
  const readOnly = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    readOnly: true,
  })
  assert.equal(readOnly.readOnly, true)
  assert.equal(fs.readFileSync(path.join(store.snapshotDir, "config"), "utf8"), configBefore)
  assert.equal(
    fs.readFileSync(path.join(store.storeRoot, "workspace.json"), "utf8"),
    workspaceBefore
  )
  await assert.rejects(() => readOnly.capture(), /read-only/)
})

test("untracked file-count limit fails before reading candidate files", async (t) => {
  const { repo, configDir } = initRepo(t)
  const delegate = (await import("../src/file-history-process.js")).runProcess
  const paths = Array.from({ length: 10_001 }, (_, index) => `bulk/${index}.txt`)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    runProcess: async (command, args, options) => {
      if (args.includes("--others")) {
        return {
          code: 0,
          stdout: Buffer.from(`${paths.join("\0")}\0`),
          stderr: Buffer.alloc(0),
          killed: false,
          truncated: false,
        }
      }
      return delegate(command, args, options)
    },
  })
  await assert.rejects(
    () => store.capture(),
    (error) =>
      error.code === "ERR_PI_FILE_HISTORY_CAPTURE" && /10000|10,000|10001/.test(error.message)
  )
})

test("gitlink entries are rejected as unsupported submodules", async (t) => {
  const { repo, configDir } = initRepo(t)
  const delegate = (await import("../src/file-history-process.js")).runProcess
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    runProcess: async (command, args, options) => {
      if (args.includes("--cached") && args.includes("--stage")) {
        return {
          code: 0,
          stdout: Buffer.from(`160000 deadbeef 0\tsubmodule\0`),
          stderr: Buffer.alloc(0),
          killed: false,
          truncated: false,
        }
      }
      return delegate(command, args, options)
    },
  })
  await assert.rejects(
    () => store.capture(),
    (error) => error.code === "ERR_PI_FILE_HISTORY_UNSUPPORTED"
  )
})

test("an early child exit cannot turn a large stdin write into a host exception", async () => {
  const result = await runProcess(process.execPath, ["-e", "process.exit(0)"], {
    env: { PATH: process.env.PATH, NODE_OPTIONS: "" },
    input: Buffer.alloc(4 * 1024 * 1024, 1),
    timeoutMs: 1000,
  })
  assert.equal(typeof result.code, "number")
})

test("private snapshots remain complete after the source repository collects its own objects", async (t) => {
  const { repo, configDir } = initRepo(t)
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  await store.pinBinding(hashSessionKey("session"), "b1", snapshot.commit)
  const sourceRefs = git(repo, ["for-each-ref", "--format=%(refname)"])
    .trim()
    .split("\n")
    .filter(Boolean)
  for (const ref of sourceRefs) git(repo, ["update-ref", "-d", ref])
  git(repo, ["gc", "--prune=now", "--quiet"])
  const check = spawnSync(
    "git",
    ["--git-dir", store.snapshotDir, "fsck", "--full", "--no-progress"],
    {
      env: buildGitEnvironment(process.env, process.platform),
      encoding: "utf8",
    }
  )
  assert.equal(check.status, 0, check.stderr)
  fs.writeFileSync(path.join(repo, "a.txt"), "after source gc\n")
  await store.restoreTree(snapshot.commit)
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n")
})

test("store initialization never includes the private store or session files in later snapshots", async (t) => {
  const { repo } = initRepo(t)
  const configDir = path.join(repo, ".pi-agent")
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
    sessionDirectories: [path.join(configDir, "sessions")],
  })
  const snapshot = await store.capture()
  const listing = await store.gitChecked(["ls-tree", "-r", "--name-only", snapshot.commit])
  assert.doesNotMatch(listing.stdout.toString("utf8"), /\.pi-agent|snapshot\.git|\.jsonl/)
})

test("oversized untracked glob paths fail collision checks without matching a tracked sibling", async (t) => {
  const { repo, configDir } = initRepo(t)
  fs.writeFileSync(path.join(repo, "globx.txt"), "tracked\n")
  git(repo, ["add", "globx.txt"])
  git(repo, ["commit", "-qm", "glob"])
  const oversizedName = process.platform === "win32" ? "glob[x].txt" : "glob*[x].txt"
  const oversized = path.join(repo, oversizedName)
  fs.writeFileSync(oversized, Buffer.alloc(FILE_HISTORY_UNTRACKED_MAX_BYTES + 1, 3))
  const store = await openFileHistoryStore({
    configDir,
    cwd: repo,
    env: { PATH: process.env.PATH },
  })
  const snapshot = await store.capture()
  await assert.rejects(
    () =>
      store.applyRestore({
        targetCommit: snapshot.commit,
        currentCommit: snapshot.commit,
        deletes: [],
        writes: [oversizedName],
      }),
    (error) => error.code === "ERR_PI_FILE_HISTORY_EXCLUDED"
  )
})
