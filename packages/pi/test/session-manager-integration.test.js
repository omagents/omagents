import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"

import { createPiSessionStore } from "../src/session-store.js"

async function hostSessionManager() {
  const explicit = process.env.OMAGENTS_PI_SESSION_MANAGER_MODULE
  const load = async (modulePath) => {
    const module = await import(pathToFileURL(modulePath).href)
    return module.SessionManager
  }
  try {
    if (explicit) return await load(explicit)
    let current = import.meta.dirname
    let chunks
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = path.join(
        current,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "bundle",
        "chunks"
      )
      try {
        if ((await fs.stat(candidate)).isDirectory()) {
          chunks = candidate
          break
        }
      } catch {
        // Walk to the next parent directory.
      }
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
    if (!chunks) return undefined
    for (const name of await fs.readdir(chunks)) {
      if (!name.endsWith(".js")) continue
      try {
        const SessionManager = await load(path.join(chunks, name))
        if (SessionManager) return SessionManager
      } catch {
        // Try the next bundled chunk.
      }
    }
  } catch {
    // The peer host is optional in offline unit runs.
  }
  return undefined
}

function message(type, id, parentId, role, text, stopReason = "stop") {
  return {
    type,
    id,
    parentId,
    timestamp: new Date(1).toISOString(),
    message: {
      role,
      content: [{ type: "text", text }],
      ...(role === "assistant" ? { stopReason } : {}),
    },
  }
}

test("materialized fork loads through the real Pi SessionManager.open()", async (t) => {
  const SessionManager = await hostSessionManager()
  if (!SessionManager) {
    t.skip("Pi SessionManager is unavailable in this offline test environment")
    return
  }
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "omagents-pi-session-open-"))
  )
  t.after(async () =>
    fs.rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 })
  )
  const store = createPiSessionStore({ configDir: root })
  const parent = path.join(root, "parent.jsonl")
  await fs.writeFile(
    parent,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "parent",
      timestamp: new Date(0).toISOString(),
      cwd: root,
    })}\n`
  )
  const branch = [
    message("message", "u1", null, "user", "completed turn"),
    message("message", "a1", "u1", "assistant", "finished"),
  ]
  const prepared = await store.prepareFork({
    isPersisted: true,
    parentSessionFile: parent,
    branchEntries: branch,
    cwd: root,
  })
  const child = await store.materializeFork({ rootJobId: "fork-open", prepared })
  const opened = SessionManager.open(child.sessionFile, store.directory())
  assert.equal(opened.getSessionId(), "fork-open")
  assert.deepEqual(
    opened.getBranch().map((entry) => entry.id),
    ["u1", "a1"]
  )
  assert.equal(opened.getCwd(), root)
})
