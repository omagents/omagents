import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiBoard } from "../src/board.js"
import { openSessionBoard } from "../src/session-board.js"

function fixture(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-session-version-"))
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }))
  return configDir
}

function fakeRunner() {
  return {
    start() {
      return { pid: 222, cancel() {} }
    },
  }
}

function seedFuture(configDir, version) {
  const directory = path.join(configDir, "omagents", "sessions", "p1")
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, "board.jsonl")
  const bytes = `${JSON.stringify({ v: version, type: "launch", jobId: "future" })}\n`
  fs.writeFileSync(file, bytes)
  return { file, bytes }
}

test("a future session event is rejected read-only without changing its bytes", async (t) => {
  const configDir = fixture(t)
  const { file, bytes } = seedFuture(configDir, 99)
  await assert.rejects(openSessionBoard({ configDir, parentSessionId: "p1" }), {
    code: "ERR_PI_SESSION_REPLAY",
  })
  assert.equal(fs.readFileSync(file, "utf8"), bytes)
})

test("a future session event fails open to an isolated Board without legacy writes", async (t) => {
  const configDir = fixture(t)
  const { file, bytes } = seedFuture(configDir, 99)
  const piBoard = await createPiBoard({ core, configDir, runner: fakeRunner() })
  assert.equal(piBoard.persistence, "isolated")
  const job = await piBoard.launch({ parentSessionId: "p1", description: "scan", prompt: "go" })
  assert.equal(piBoard.board.get(job.id).executionState, "running")
  assert.equal(fs.readFileSync(file, "utf8"), bytes)
  await piBoard.dispose()
})

test("a live session lock makes the second opener read-only without a repair flow", async (t) => {
  const configDir = fixture(t)
  const first = await createPiBoard({ core, configDir, runner: fakeRunner() })
  const second = await createPiBoard({ core, configDir, runner: fakeRunner() })
  const job = await first.launch({ parentSessionId: "p1", description: "owned", prompt: "go" })
  await assert.rejects(
    second.launch({ parentSessionId: "p1", description: "blocked", prompt: "go" }),
    {
      code: "ERR_PI_SESSION_READ_ONLY",
    }
  )
  assert.equal(first.board.get(job.id).executionState, "running")
  await first.dispose()
  await second.dispose()
})
