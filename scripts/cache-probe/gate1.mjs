// Gate 1: installed-host and wire probe for a part-level cache hint.
//
// Traverses the real host path (`opencode run --standalone`) against a local
// Anthropic-compatible loopback, with an isolated HOME/XDG tree and a dummy
// API key, in TWO modes:
//
//   hinted  - the stable marked part carries `cache: { type: "ephemeral" }`
//   control - the identical part has no `cache` field (negative control)
//
// The stable part sits in the last user message's content, followed by a plain
// tail part, so `@opencode/ai`'s `auto` policy marks the tail (not the stable
// part) for its conversation-tail breakpoint. This makes the stable part's
// `cache_control` attributable to the manual hint: it must be present in hinted
// mode and absent in control mode (where only the tail and the system/tool
// boundaries carry auto breakpoints).
//
// Exit codes:
//   0 - attributable: hinted markedTextFound && cacheControlFound AND
//       control markedTextFound && !cacheControlFound
//   2 - hint stripped/ignored (hinted lacks cache_control, or the control also
//       shows one, or the marked text is missing or misplaced)
//   1 - harness failure (host did not complete against the loopback, no
//       capture, or an internal error)
//
// No real model is ever called and no real credential is read or printed.

import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { classifyHint } from "./analyze.mjs"
import { startLoopback } from "./loopback.mjs"
import { MARKER } from "./probe-plugin.js"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "../..")
const gate1Dir = join(repoRoot, ".omagents", "cache-experiments", "gate1")

const PROVIDER_ID = "probe"
const MODEL_ID = "probe-model"
const API_KEY = "probe"
const TIMEOUT_MS = Number(process.env.OMAGENTS_GATE1_TIMEOUT_MS || 120_000)

function resolveOpenCodeBin() {
  if (process.env.OMAGENTS_OPENCODE_BIN) return process.env.OMAGENTS_OPENCODE_BIN
  const home = process.env.HOME || ""
  const pinned = join(
    home,
    ".local",
    "share",
    "mise",
    "installs",
    "opencode",
    "2.4.5",
    "node_modules",
    ".bin",
    "opencode"
  )
  return existsSync(pinned) ? pinned : "opencode"
}

function hostVersionSync(bin) {
  const result = spawnSync(bin, ["--version"], { encoding: "utf8" })
  return (result.stdout || result.stderr || "").trim() || null
}

// The packed `@opencode/ai` tarball is obtained once with `npm pack` (see the
// README) and read here for its version and integrity. It is metadata only: the
// host ships its own bundled copy and this package is never added to any
// package.json.
function aiPackageInfo() {
  const pkgDir = process.env.OMAGENTS_GATE1_AI_PACKAGE_DIR || join(gate1Dir, "ai-package")
  const tarball = join(pkgDir, "opencode-ai-2.4.5.tgz")
  const unpackedPkg = join(pkgDir, "unpacked", "package", "package.json")
  const info = { version: null, integrity: null, sha256: null }
  if (existsSync(tarball)) {
    const buf = readFileSync(tarball)
    info.integrity = "sha512-" + createHash("sha512").update(buf).digest("base64")
    info.sha256 = createHash("sha256").update(buf).digest("hex")
  }
  if (existsSync(unpackedPkg)) {
    info.version = JSON.parse(readFileSync(unpackedPkg, "utf8")).version
  }
  return info
}

// Extract a bare semantic version ("2.4.5") from the host's `--version`
// output ("opencode v2.4.5"). Returns null when no version is present.
function hostVersionNumber(hostVersion) {
  if (typeof hostVersion !== "string" || !hostVersion) return null
  const match = /v?(\d+\.\d+\.\d+)/.exec(hostVersion)
  return match ? match[1] : null
}

// The controller requires the exact published `@opencode/ai` version (read from
// the unpacked fixture) to equal the running host's `--version`. Fail closed:
// a missing fixture or an unparseable host version is a harness failure, never a
// silent pass.
function evaluateVersionGate(hostVersion, ai) {
  if (!ai.version) {
    return {
      versionMatches: false,
      comparedHostVersion: hostVersionNumber(hostVersion),
      reason:
        "AI package fixture missing: run the README one-time `npm pack` step so " +
        "the unpacked @opencode/ai package is available at " +
        ".omagents/cache-experiments/gate1/ai-package/",
    }
  }
  const hostNum = hostVersionNumber(hostVersion)
  if (!hostNum) {
    return {
      versionMatches: false,
      comparedHostVersion: null,
      reason: `could not parse a semantic version from host output: ${JSON.stringify(hostVersion)}`,
    }
  }
  if (ai.version !== hostNum) {
    return {
      versionMatches: false,
      comparedHostVersion: hostNum,
      reason:
        `version mismatch: host reports ${hostNum} but the @opencode/ai fixture is ${ai.version}. ` +
        `Re-pack the fixture with the installed host's exact version.`,
    }
  }
  return { versionMatches: true, comparedHostVersion: hostNum, reason: null }
}

function killTree(child) {
  if (!child || !child.pid) return
  // POSIX: the child is spawned detached, so it leads its own process group and
  // a negative PID signals the entire tree. Windows has no process groups, so
  // terminate the tree explicitly with `taskkill /T`.
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    return
  }
  try {
    process.kill(-child.pid, "SIGTERM")
  } catch {
    /* group already gone */
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      /* group already gone */
    }
  }, 500).unref()
}

function runBounded(bin, args, env, cwd, timeoutMs) {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      env,
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let finished = false
    const finish = (status) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      // Reap any lingering server child in the process group after the CLI exits.
      killTree(child)
      resolvePromise({ status, stdout, stderr })
    }
    const timer = setTimeout(() => finish("timeout"), timeoutMs)
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("error", (err) => finish({ error: err.message }))
    child.on("exit", (code, signal) => finish({ code, signal }))
  })
}

function writePluginDir(pluginDir) {
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify({ name: "omagents-cache-probe", type: "module", main: "index.js" }, null, 2) +
      "\n"
  )
  copyFileSync(join(here, "probe-plugin.js"), join(pluginDir, "index.js"))
}

function writeConfig(configDir, pluginDir, loopbackUrl) {
  mkdirSync(join(configDir, "opencode"), { recursive: true })
  const config = {
    $schema: "https://opencode.ai/config.json",
    plugins: [pluginDir],
    model: { providerID: PROVIDER_ID, model: MODEL_ID },
    providers: {
      [PROVIDER_ID]: {
        package: "@opencode/ai/providers/anthropic-compatible",
        settings: {
          baseURL: `${loopbackUrl}/v1`,
          apiKey: API_KEY,
        },
        models: {
          [MODEL_ID]: { name: "Probe Model" },
        },
      },
    },
  }
  writeFileSync(
    join(configDir, "opencode", "opencode.json"),
    JSON.stringify(config, null, 2) + "\n"
  )
}

function readCaptures(captureDir) {
  const bodies = []
  try {
    for (const file of readdirSync(captureDir).sort()) {
      if (!file.startsWith("request-") || !file.endsWith(".json")) continue
      const record = JSON.parse(readFileSync(join(captureDir, file), "utf8"))
      bodies.push(record)
    }
  } catch {
    /* missing capture dir */
  }
  return bodies
}

// Locate the marked block in a wire body (JSON), returning its position, whether
// it is the last content block of its message, and the block after it (the tail).
function locateMarkedBlock(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null

  const scan = (content) => {
    if (!Array.isArray(content)) return null
    for (let i = 0; i < content.length; i++) {
      const part = content[i]
      if (!part || typeof part !== "object" || typeof part.text !== "string") continue
      if (!part.text.includes(MARKER)) continue
      const cacheControlOnBlock = Boolean(
        part.cache_control &&
        (part.cache_control.type === "ephemeral" || part.cache_control.type === "persistent")
      )
      return {
        contentIndex: i,
        totalBlocks: content.length,
        isLastBlock: i === content.length - 1,
        block: part,
        tailBlock: i + 1 < content.length ? content[i + 1] : null,
        cacheControlOnBlock,
      }
    }
    return null
  }

  if (Array.isArray(parsed.system)) {
    const r = scan(parsed.system)
    if (r) return { ...r, location: "system", role: "system", messageIndex: null }
  }
  if (Array.isArray(parsed.messages)) {
    for (let mi = 0; mi < parsed.messages.length; mi++) {
      const msg = parsed.messages[mi]
      const r = scan(msg && msg.content)
      if (r) return { ...r, location: "messages", role: msg?.role ?? null, messageIndex: mi }
    }
  }
  return null
}

// Classify one mode's captures. `markedTextFound`/`cacheControlFound` come from
// `classifyHint` (attributed to the marked block's enclosing JSON literal); the
// location evidence prefers the fullest request body carrying the marker.
function classifyCaptures(captures) {
  let markedTextFound = false
  let cacheControlFound = false
  let positions = []
  let located = null
  for (const record of captures) {
    const result = classifyHint(record.body, MARKER)
    if (result.markedTextFound) markedTextFound = true
    if (result.cacheControlFound) cacheControlFound = true
    positions.push(...result.cacheControlPositions)

    const loc = locateMarkedBlock(record.body)
    if (loc && (!located || loc.totalBlocks > located.totalBlocks)) located = loc
  }
  return {
    markedTextFound,
    cacheControlFound,
    cacheControlPositions: [...new Set(positions)].sort((a, b) => a - b),
    location: located,
  }
}

function isHintedEnv(mode) {
  return mode === "hint" ? "1" : "0"
}

// Run one mode against a fresh isolated tree and loopback.
async function runMode(bin, mode) {
  const base = join(gate1Dir, mode)
  const home = join(base, "home")
  const captureDir = join(base, "captures")
  const pluginDir = join(base, "plugin")
  const workDir = join(base, "work")

  for (const dir of [home, captureDir, pluginDir, workDir]) {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
  }

  const loopback = await startLoopback({ captureDir })

  const configDir = join(home, "config")
  writePluginDir(pluginDir)
  writeConfig(configDir, pluginDir, loopback.url)

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configDir,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    // Drive the probe's hinted/control mode through the isolated environment.
    OMAGENTS_CACHE_PROBE_HINT: isHintedEnv(mode),
    // Defensive: keep any ambient credential from leaking into the child's
    // provider resolution; the loopback only ever sees the dummy "probe" key.
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
  for (const key of Object.keys(env)) {
    if (
      /^(ANTHROPIC|OPENAI|GITHUB|EXA|KEENABLE|YDC|OPENCODE_API)/i.test(key) &&
      key !== "OPENCODE_DISABLE_AUTOUPDATE"
    ) {
      delete env[key]
    }
  }
  mkdirSync(env.XDG_DATA_HOME, { recursive: true })
  mkdirSync(env.XDG_CACHE_HOME, { recursive: true })
  mkdirSync(env.XDG_STATE_HOME, { recursive: true })

  const start = Date.now()
  const run = await runBounded(
    bin,
    ["run", "--standalone", "--model", `${PROVIDER_ID}/${MODEL_ID}`, "synthetic cache probe"],
    env,
    workDir,
    TIMEOUT_MS
  )
  const durationMs = Date.now() - start

  const captures = readCaptures(captureDir)
  await loopback.close()

  return {
    mode,
    run,
    durationMs,
    captures,
    captureDir,
    hostCompleted:
      typeof run.status.code === "number" && run.status.code === 0 && captures.length > 0,
  }
}

function modeResult(result) {
  const c = classifyCaptures(result.captures)
  const block = c.location ? JSON.stringify(c.location.block, null, 2) : null
  const tailBlock = c.location?.tailBlock ? JSON.stringify(c.location.tailBlock, null, 2) : null
  return {
    named: result.mode === "hint" ? "hinted" : "control",
    capturePath: result.captureDir,
    requestCount: result.captures.length,
    hostCompleted: result.hostCompleted,
    run: { status: result.run.status, durationMs: result.durationMs },
    markedTextFound: c.markedTextFound,
    cacheControlFound: c.cacheControlFound,
    cacheControlPositions: c.cacheControlPositions,
    location: c.location
      ? {
          location: c.location.location,
          role: c.location.role,
          messageIndex: c.location.messageIndex,
          contentIndex: c.location.contentIndex,
          totalBlocks: c.location.totalBlocks,
          isLastBlock: c.location.isLastBlock,
          cacheControlOnBlock: c.location.cacheControlOnBlock,
        }
      : null,
    stableBlock: block,
    tailBlock,
  }
}

async function main() {
  const bin = resolveOpenCodeBin()
  const version = hostVersionSync(bin)
  const ai = aiPackageInfo()
  const versionGate = evaluateVersionGate(version, ai)

  const aiPackage = {
    ...ai,
    versionMatches: versionGate.versionMatches,
    comparedHostVersion: versionGate.comparedHostVersion,
  }

  // Fail closed on version mismatch or a missing fixture before running the host.
  if (!versionGate.versionMatches) {
    const summary = {
      ok: false,
      harnessFailure: true,
      stripped: false,
      hostVersion: version,
      aiPackage,
      error: versionGate.reason,
      hinted: null,
      control: null,
      detail: null,
    }
    writeFileSync(join(gate1Dir, "gate1-result.json"), JSON.stringify(summary, null, 2) + "\n")
    console.error(JSON.stringify(summary, null, 2))
    process.exit(1)
  }

  const hinted = modeResult(await runMode(bin, "hint"))
  const control = modeResult(await runMode(bin, "control"))

  const harnessFailure = !hinted.hostCompleted || !control.hostCompleted

  const hintedAttributable =
    hinted.markedTextFound &&
    hinted.cacheControlFound &&
    hinted.location?.isLastBlock === false &&
    hinted.location?.cacheControlOnBlock === true
  const controlAttributable =
    control.markedTextFound &&
    !control.cacheControlFound &&
    control.location?.cacheControlOnBlock === false
  const attributable = hintedAttributable && controlAttributable

  const summary = {
    ok: attributable,
    harnessFailure,
    stripped: harnessFailure ? false : !attributable,
    hostVersion: version,
    aiPackage,
    hinted: {
      markedTextFound: hinted.markedTextFound,
      cacheControlFound: hinted.cacheControlFound,
    },
    control: {
      markedTextFound: control.markedTextFound,
      cacheControlFound: control.cacheControlFound,
    },
    detail: {
      hinted: { ...hinted },
      control: { ...control },
    },
  }
  writeFileSync(join(gate1Dir, "gate1-result.json"), JSON.stringify(summary, null, 2) + "\n")

  if (harnessFailure) {
    console.error(JSON.stringify(summary, null, 2))
    process.exit(1)
  }
  console.log(JSON.stringify(summary, null, 2))
  process.exit(attributable ? 0 : 2)
}

main().catch((err) => {
  const summary = {
    ok: false,
    harnessFailure: true,
    error: err?.stack || String(err),
  }
  console.error(JSON.stringify(summary, null, 2))
  process.exit(1)
})
