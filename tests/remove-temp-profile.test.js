import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { ensureBoardService, resolveBoardServicePaths } from "@omagents/core"

import { removeTempProfile } from "./remove-temp-profile.js"

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

test(
  "a temporary profile is removed only after every nested service stopped",
  { timeout: 60000 },
  async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-remove-profile-"))
    // The host owns a service at the storage directory, one level below the
    // directory the test created; that nesting is what the old cleanup missed.
    const profileRoot = path.join(directory, "opencode", "storage")
    fs.mkdirSync(profileRoot, { recursive: true })
    const service = await ensureBoardService({ profileRoot })
    t.after(() => removeTempProfile(directory).catch(() => {}))
    assert.equal(processAlive(service.pid), true)

    await removeTempProfile(directory)

    assert.equal(fs.existsSync(directory), false)
    assert.equal(processAlive(service.pid), false, "the nested service stopped with the profile")
    assert.equal(fs.existsSync(resolveBoardServicePaths(profileRoot).endpointPath), false)
  }
)
