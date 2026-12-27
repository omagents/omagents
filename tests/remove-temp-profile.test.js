import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { removeTempProfile } from "./remove-temp-profile.js"

test("a temporary profile removes nested Session state without a Board Service", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-remove-profile-"))
  const session = path.join(directory, "omagents", "sessions", "parent-1")
  fs.mkdirSync(path.join(session, "subagents"), { recursive: true })
  fs.mkdirSync(path.join(session, "transcripts"), { recursive: true })
  fs.writeFileSync(path.join(session, "board.jsonl"), "")
  fs.writeFileSync(path.join(session, "session.lock"), "")

  await removeTempProfile(directory)

  assert.equal(fs.existsSync(directory), false)
})
