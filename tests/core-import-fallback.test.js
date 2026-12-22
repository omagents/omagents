import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const ROOT = path.resolve(import.meta.dirname, "..")

// The OpenCode host runtime (Bun) caches failed module resolutions for the
// whole process lifetime. A worktree whose `npm install` has not finished
// when the local `.opencode/plugins/index.js` first loads therefore stays
// broken until the host restarts, even after the install completes. The
// OpenCode adapter must stay loadable with no installed dependencies by
// falling back to the sibling Core source tree.
test("the OpenCode adapter loads without installed dependencies", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-no-deps-"))
  try {
    fs.cpSync(path.join(ROOT, "packages/opencode/src"), path.join(tmp, "packages/opencode/src"), {
      recursive: true,
    })
    fs.cpSync(path.join(ROOT, "packages/core/src"), path.join(tmp, "packages/core/src"), {
      recursive: true,
    })
    fs.cpSync(path.join(ROOT, "packages/core/hooks"), path.join(tmp, "packages/core/hooks"), {
      recursive: true,
    })
    fs.cpSync(
      path.join(ROOT, "packages/core/mcp-servers/base.json"),
      path.join(tmp, "packages/core/mcp-servers/base.json")
    )

    const adapterUrl = pathToFileURL(path.join(tmp, "packages/opencode/src/index.js")).href
    const script = `
      const mod = await import(${JSON.stringify(adapterUrl)});
      if (mod.default?.id !== "omagents") throw new Error("missing V2 descriptor");
      if (typeof mod.OmagentsPlugin !== "function") throw new Error("missing V1 export");
      console.log("OK");
    `
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: tmp,
      encoding: "utf8",
      timeout: 60_000,
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.ok(result.stdout.includes("OK"), result.stderr || result.stdout)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// In published installs the bare specifier and the sibling-source fallback
// resolve to the same installed Core package, so import semantics stay
// unchanged. Pin that equivalence so the fallback never diverges.
test("the sibling Core fallback target exists beside the adapter", () => {
  const adapter = path.join(ROOT, "packages/opencode/src/index.js")
  const fallback = path.join(ROOT, "packages/core/src/index.js")
  assert.ok(fs.existsSync(adapter))
  assert.ok(
    fs.existsSync(fallback),
    "packages/core/src/index.js must exist for the no-dependency fallback"
  )
  // job-presenters.js already imports Core through the same relative form,
  // which has shipped unchanged across published layouts since 0.14.
  const presenter = fs.readFileSync(
    path.join(ROOT, "packages/opencode/src/job-presenters.js"),
    "utf8"
  )
  assert.ok(
    presenter.includes("../../core/src/index.js"),
    "job-presenters.js must keep importing the sibling Core source"
  )
})
