import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { removeTempProfile } from "./remove-temp-profile.js"

const ROOT = path.resolve(import.meta.dirname, "..")

test("V1 system prompt replaces every Superpowers docs root with docs", () => {
  const script = `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import mod from "./packages/opencode/src/index.js";
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-v1-docs-test-"));
    try {
      const plugin = await mod.server({ omagents: {
        jobStorePath: path.join(storage, "job-board.json"),
        tuiStatePath: path.join(storage, "tui-state.json")
      } });
      const output = { system: [] };
      await plugin["experimental.chat.system.transform"]({}, output);
      await plugin.dispose?.();
      console.log(JSON.stringify(output.system));
    } finally {
      try {
        const { stopBoardService } = await import("@omagents/core");
        await stopBoardService({ profileRoot: storage });
      } catch {}
      try {
        fs.rmSync(storage, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {}
    }
  `
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, SHELL: "omagents-test-shell" },
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split("\n")
  const system = JSON.parse(lines.at(-1))

  assert.ok(
    system.some(
      (part) =>
        typeof part === "string" &&
        part.includes("replace every `docs/superpowers` path prefix with `docs`") &&
        part.includes("`docs/specs/`") &&
        part.includes("`docs/plans/`") &&
        part.includes("read-only history")
    ),
    "V1 must receive the same future-proof documentation-path preference"
  )
})
