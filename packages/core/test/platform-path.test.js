import assert from "node:assert/strict"
import path from "node:path"
import { test } from "node:test"

import { platformPath } from "../src/index.js"

test("platformPath selects deterministic POSIX and Windows path semantics on every host", () => {
  const posix = platformPath("linux")
  const win32 = platformPath("win32")

  assert.equal(posix, path.posix)
  assert.equal(platformPath("darwin"), path.posix)
  assert.equal(win32, path.win32)
  assert.equal(posix.delimiter, ":")
  assert.equal(win32.delimiter, ";")
  assert.equal(posix.join("/usr/bin", "node"), "/usr/bin/node")
  assert.equal(
    win32.join("C:\\Program Files\\Node", "node.exe"),
    "C:\\Program Files\\Node\\node.exe"
  )
  assert.equal(posix.resolve("/custom/node"), "/custom/node")
  assert.equal(win32.resolve("C:\\custom\\node.exe"), "C:\\custom\\node.exe")
  assert.equal(posix.basename("/usr/bin/node"), "node")
  assert.equal(win32.basename("C:\\custom\\node.exe"), "node.exe")
})
