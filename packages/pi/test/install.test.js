import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import { installPi } from "../src/install.js"

const ROOT = path.resolve(import.meta.dirname, "..")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))

test("installer delegates to pi install with the exact package version", async () => {
  const calls = []
  const result = await installPi({
    root: ROOT,
    env: {},
    spawn: async (command, args) => {
      calls.push([command, args])
      return { status: 0 }
    },
  })

  assert.equal(result.status, 0)
  assert.equal(result.source, `npm:@omagents/omagents-pi@${pkg.version}`)
  assert.deepEqual(calls, [["pi", ["install", `npm:@omagents/omagents-pi@${pkg.version}`]]])
})

test("installer supports internal bin and source overrides", async () => {
  const calls = []
  const result = await installPi({
    root: ROOT,
    env: { OMAGENTS_PI_BIN: "/opt/pi", OMAGENTS_PI_SOURCE: "file:/tmp/omagents-pi.tgz" },
    spawn: async (command, args) => {
      calls.push([command, args])
      return { status: 0 }
    },
  })

  assert.equal(result.source, "file:/tmp/omagents-pi.tgz")
  assert.deepEqual(calls, [["/opt/pi", ["install", "file:/tmp/omagents-pi.tgz"]]])
})

test("a missing pi binary is actionable and non-zero", async () => {
  await assert.rejects(
    () =>
      installPi({
        root: ROOT,
        env: {},
        spawn: async () => ({ error: new Error("spawn pi ENOENT") }),
      }),
    /Install Pi first[\s\S]*npx @omagents\/omagents-pi/
  )
})

test("a failing pi install rejects with the exit status", async () => {
  await assert.rejects(
    () => installPi({ root: ROOT, env: {}, spawn: async () => ({ status: 7 }) }),
    /pi install exited with status 7/
  )
})

test("CLI accepts only --help and --version", () => {
  const bin = path.join(ROOT, "bin", "install.js")

  const help = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /npx @omagents\/omagents-pi/)
  assert.match(help.stdout, /without a positional host argument/)

  const version = spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8" })
  assert.equal(version.status, 0)
  assert.equal(version.stdout.trim(), pkg.version)

  const unknown = spawnSync(process.execPath, [bin, "install"], { encoding: "utf8" })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /Unknown or unexpected arguments: install/)
})
