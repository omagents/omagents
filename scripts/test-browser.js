import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"

import { ROOT, run } from "./pack-all.js"

export const BROWSER_INSTALL_HINT =
  "The pinned Playwright Chromium is not installed. Run `npm run browser:install` before `npm run test:browser`."

const require = createRequire(import.meta.url)
const env = {
  ...process.env,
  PLAYWRIGHT_BROWSERS_PATH: path.join(ROOT, ".omagents", "playwright-browsers"),
}
// In-process verification must resolve the same pinned browser location that
// `browser:install` writes to.
process.env.PLAYWRIGHT_BROWSERS_PATH = env.PLAYWRIGHT_BROWSERS_PATH
const preparationTimeoutMs = positiveTimeout(
  process.env.OMAGENTS_BROWSER_PREPARE_TIMEOUT_MS ?? 900_000,
  "OMAGENTS_BROWSER_PREPARE_TIMEOUT_MS"
)
const installTimeoutMs = positiveTimeout(
  process.env.OMAGENTS_BROWSER_INSTALL_TIMEOUT_MS ?? preparationTimeoutMs,
  "OMAGENTS_BROWSER_INSTALL_TIMEOUT_MS"
)

function positiveTimeout(value, name) {
  const timeout = Number(value)
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error(`${name} must be a positive number: ${value}`)
  }
  return timeout
}

/**
 * The only path allowed to reach the network. CI and publish preparation run
 * this explicitly; verification itself never installs anything.
 */
export async function installPinnedBrowser() {
  const playwrightCli = path.join(
    path.dirname(require.resolve("playwright/package.json")),
    "cli.js"
  )
  const installArgs = [playwrightCli, "install", "chromium"]
  if (process.env.OMAGENTS_PLAYWRIGHT_WITH_DEPS === "1") installArgs.push("--with-deps")
  await run(process.execPath, installArgs, {
    cwd: ROOT,
    env,
    echo: true,
    timeoutMs: installTimeoutMs,
  })
}

export function assertPinnedBrowser() {
  if (process.env.OMAGENTS_PLAYWRIGHT_EXECUTABLE) {
    if (!fs.existsSync(process.env.OMAGENTS_PLAYWRIGHT_EXECUTABLE)) {
      throw new Error(
        `OMAGENTS_PLAYWRIGHT_EXECUTABLE does not exist: ${process.env.OMAGENTS_PLAYWRIGHT_EXECUTABLE}`
      )
    }
    return process.env.OMAGENTS_PLAYWRIGHT_EXECUTABLE
  }
  const { chromium } = require("playwright")
  let executable
  try {
    executable = chromium.executablePath()
  } catch {
    executable = undefined
  }
  if (!executable || !fs.existsSync(executable)) {
    throw new Error(`${BROWSER_INSTALL_HINT} (expected ${executable ?? "a pinned Chromium"})`)
  }
  return executable
}

const installMode = process.argv.includes("--install")

if (installMode) {
  await installPinnedBrowser()
} else {
  // Fail fast before packing or preparation: a missing browser can only be
  // produced by the explicit install command above.
  assertPinnedBrowser()
  await run(process.execPath, [path.join(ROOT, "scripts", "prepare-browser-clean-room.js")], {
    cwd: ROOT,
    env,
    echo: true,
    timeoutMs: preparationTimeoutMs,
  })

  const browserTimeoutMs = positiveTimeout(
    process.env.OMAGENTS_BROWSER_TEST_TIMEOUT_MS ?? 120_000,
    "OMAGENTS_BROWSER_TEST_TIMEOUT_MS"
  )
  await run(
    process.execPath,
    [
      "--import",
      "tsx",
      "--test",
      "--test-reporter=spec",
      path.join(ROOT, "packages", "dsh", "test", "browser-job-board.spec.ts"),
    ],
    { cwd: ROOT, env, echo: true, timeoutMs: browserTimeoutMs }
  )
}
