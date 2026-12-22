import { test } from "node:test"
import assert from "node:assert"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { staleBuildOutput } from "../scripts/release-utils.js"

// `packages/dsh/dist` is committed so a fresh checkout can run the DSH tests
// without building. That only stays honest when a source change is accompanied
// by the rebuilt artifacts, so the gate compares these paths before and after
// its build. These tests exercise the decision against a real Git repository
// instead of trusting a hand-written string.

function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-dist-drift-"))
  const git = (...args) =>
    spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    })
  git("init", "-q")
  fs.mkdirSync(path.join(root, "packages/dsh/dist"), { recursive: true })
  fs.writeFileSync(path.join(root, "packages/dsh/dist/client.js"), "export const built = 1\n")
  fs.writeFileSync(path.join(root, "README.md"), "source\n")
  git("add", "-A")
  git("commit", "-qm", "initial")
  return { root, git }
}

test("an unchanged build output reports no drift", (t) => {
  const { root } = repository()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  assert.deepEqual(staleBuildOutput(root), [])
})

test("a modified build artifact is reported as drift", (t) => {
  const { root } = repository()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "packages/dsh/dist/client.js"), "export const built = 2\n")
  assert.deepEqual(staleBuildOutput(root), [" M packages/dsh/dist/client.js"])
})

test("an untracked artifact inside the build output is drift too", (t) => {
  const { root } = repository()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "packages/dsh/dist/extra.js"), "export {}\n")
  assert.deepEqual(staleBuildOutput(root), ["?? packages/dsh/dist/extra.js"])
})

test("source changes outside the build output are not drift", (t) => {
  const { root } = repository()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "README.md"), "changed source\n")
  assert.deepEqual(staleBuildOutput(root), [])
})

test("the release gate checks build drift after it builds", () => {
  const gate = fs.readFileSync(new URL("../scripts/check-release.js", import.meta.url), "utf8")
  const build = gate.indexOf('runStep(["run", "build"')
  const check = gate.indexOf("staleBuildOutput(root")
  assert.ok(build > 0, "the gate must build the DSH workspace")
  assert.ok(check > build, "the drift check must run after the build")
  assert.match(gate, /Tracked build output is stale/)
})
