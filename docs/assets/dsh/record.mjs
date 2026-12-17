// Record the DSH demo from the real packed Web composition.
//
// This boots the isolated packed clean room (host + client from the release
// tarballs), overlays a model route, drives a real session through the browser,
// and records the browser. No job state is fabricated: every row in the Job
// Board comes from a native DSH subagent that the model actually started.
//
// Requires DOOPAI_API_KEY (or any route configured in model.patch.yml) and
// chromium. Outputs pi-style assets next to this file:
//   dsh-demo.mp4, dsh-demo.gif, dsh-demo-poster.png, dsh-board.png, dsh-chat.png

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { chromium } from "playwright"

import { ensureCleanRoom } from "../../../scripts/packed-harness.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PATCH = path.join(HERE, "model.patch.yml")
const VIDEO_DIR = path.join(os.tmpdir(), "omagents-dsh-demo-video")
const apiKey = process.env.DOOPAI_API_KEY
if (!apiKey) throw new Error("DOOPAI_API_KEY is required to record the demo")

const PROMPT =
  "Start three background subagents. Give each one the shell command `sleep 14; echo lane finished` " +
  "and tell it to reply with the output. Descriptions: 'Research MCP catalog', 'Audit release notes', " +
  "and 'Review job board UI'. Reply as soon as all three are started; do not wait for them."

function fileURLToPath(url) {
  return decodeURIComponent(new URL(url).pathname)
}

function importFrom(root, specifier) {
  return import(pathToFileURL(path.join(root, ...specifier.split("/"))).href)
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" })
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`)
}

async function waitFor(callback, label, timeout = 90_000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeout) {
    try {
      const value = await callback()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ""}`)
}

const summary = await ensureCleanRoom({ pack: true })
const profile = summary.profileDirectory
// The clean room is reused across runs; start the demo from an empty Board and
// an empty session list so the sidebar and the Job Board show only this run.
fs.rmSync(path.join(profile, "omagents", "job-board.json"), { force: true })
fs.rmSync(path.join(summary.dshHome, "sessions"), { recursive: true, force: true })

fs.rmSync(VIDEO_DIR, { recursive: true, force: true })
fs.mkdirSync(VIDEO_DIR, { recursive: true })

Object.assign(process.env, {
  HOME: summary.home,
  USERPROFILE: summary.home,
  DSH_HOME: summary.dshHome,
  DSH_TELEMETRY_DISABLED: "1",
  DOOPAI_API_KEY: apiKey,
  OMAGENTS_SEARCH_PROVIDER: "auto",
  EXA_API_KEY: "",
  KEENABLE_API_KEY: "",
  YDC_API_KEY: "",
})

const { runProfile } = await importFrom(profile, "node_modules/@deepseek-ai/dsh/lib/profile-boot.js")
const { createLaunchEnvironmentSnapshot } = await importFrom(
  profile,
  "node_modules/@deepseek-ai/dsh-launch-environment/lib/index.js"
)
const environment = createLaunchEnvironmentSnapshot([
  {
    source: "process",
    values: {
      HOME: summary.home,
      USERPROFILE: summary.home,
      DSH_HOME: summary.dshHome,
      DSH_TELEMETRY_DISABLED: "1",
      DOOPAI_API_KEY: apiKey,
      OMAGENTS_SEARCH_PROVIDER: "auto",
      EXA_API_KEY: "",
      KEENABLE_API_KEY: "",
      YDC_API_KEY: "",
    },
  },
])

const port = await freePort()
const running = await runProfile({
  environment,
  profile: "web",
  patchFiles: [PATCH],
  args: ["--no-open", "--host", "127.0.0.1", "--port", String(port)],
})
const { ctx } = running
await ctx.loader.await()

function runtimeOf() {
  const direct = ctx.get("omagents")
  if (direct) return direct
  for (const entry of ctx.loader.entries()) {
    if (entry.options.name === "@omagents/omagents-dsh") {
      const runtime = entry.fiber?.ctx.get("omagents")
      if (runtime) return runtime
    }
  }
  throw new Error("OmAgents runtime is unavailable")
}
let runtime = runtimeOf()
const entries = []
ctx.emit(ctx.webServer, "webserver/entry-url", ctx.webApp.getAdvertisedUrl(), entries)
const url = (entries.find((candidate) => candidate.open) ?? entries[0]).url
console.log("[demo] Host ready")

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.OMAGENTS_CHROMIUM || "/usr/bin/chromium",
})
const context = await browser.newContext({
  viewport: { width: 1440, height: 810 },
  colorScheme: "light",
  locale: "en-US",
  recordVideo: { dir: VIDEO_DIR, size: { width: 1440, height: 810 } },
})
const page = await context.newPage()
page.on("pageerror", (error) => console.log("[demo][pageerror]", error.message))

async function overlay() {
  await page.evaluate(() => {
    if (document.getElementById("omagents-demo-overlay")) return
    const style = document.createElement("style")
    style.textContent = `
      #omagents-demo-overlay { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font-family: Inter, "Segoe UI", system-ui, sans-serif; }
      #omagents-demo-intro { position: absolute; inset: 0; display: grid; place-items: center; background: rgba(8,11,24,.72); backdrop-filter: blur(3px); transition: opacity .55s ease; }
      #omagents-demo-intro .card { width: 760px; padding: 44px 48px; border-radius: 24px; color: #e8ecff;
        background: radial-gradient(700px 380px at 8% -20%, rgba(99,102,241,.5), transparent 62%),
                    radial-gradient(600px 360px at 100% 120%, rgba(139,92,246,.42), transparent 60%), #0d1226;
        border: 1px solid rgba(148,163,255,.26); box-shadow: 0 40px 110px rgba(0,0,0,.55); }
      #omagents-demo-intro .kicker { font-size: 15px; letter-spacing: .22em; text-transform: uppercase; color: #a5b4fc; font-weight: 700; }
      #omagents-demo-intro h1 { margin: 14px 0 10px; font-size: 46px; line-height: 1.1; letter-spacing: -.02em; }
      #omagents-demo-intro p { margin: 0; color: #a9b4da; font-size: 20px; line-height: 1.45; }
      #omagents-demo-intro .pkg { margin-top: 22px; display: inline-block; font-family: "JetBrains Mono", Menlo, monospace; font-size: 15px;
        color: #c7d2fe; border: 1px solid rgba(148,163,255,.3); background: rgba(13,18,38,.7); padding: 8px 14px; border-radius: 999px; }
      #omagents-demo-caption { position: absolute; left: 24px; bottom: 24px; max-width: 780px; padding: 12px 18px; border-radius: 12px;
        color: #f8faff; font-size: 17px; font-weight: 600; letter-spacing: -.01em; background: rgba(13,18,38,.9);
        border: 1px solid rgba(148,163,255,.34); box-shadow: 0 12px 32px rgba(0,0,0,.28); opacity: 0; transition: opacity .35s ease; }
      #omagents-demo-caption.on { opacity: 1; }
    `
    document.head.append(style)
    const root = document.createElement("div")
    root.id = "omagents-demo-overlay"
    root.innerHTML = `
      <div id="omagents-demo-intro">
        <div class="card">
          <div class="kicker">OmAgents · DeepSeek Harness</div>
          <h1>Background subagents<br />with a durable Job Board</h1>
          <p>Real subagent sessions. Live status, cancellation, and state that survives a Host restart.</p>
          <div class="pkg">@omagents/omagents-dsh</div>
        </div>
      </div>
      <div id="omagents-demo-caption"></div>
    `
    document.body.append(root)
  })
}

async function caption(text) {
  await page.evaluate((value) => {
    const node = document.getElementById("omagents-demo-caption")
    if (!node) return
    node.textContent = value
    node.classList.toggle("on", Boolean(value))
  }, text)
}

async function still(name) {
  await caption("")
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(HERE, name) })
  await caption("")
}

await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 })
for (let index = 0; index < 3; index += 1) {
  const dialog = page
    .locator(
      'div[role="dialog"][aria-label="Preview Notice"], div[role="dialog"][aria-label="Get started"]'
    )
    .first()
  const visible = await dialog
    .waitFor({ state: "visible", timeout: 4_000 })
    .then(() => true)
    .catch(() => false)
  if (!visible) break
  const label = await dialog.getAttribute("aria-label")
  if (label === "Preview Notice") {
    await dialog.getByRole("button", { name: "Continue", exact: true }).click()
  } else {
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
  }
  await page.waitForTimeout(400)
}
const videoStartedAt = Date.now()
await overlay()
await page.waitForTimeout(2_600)
await page.evaluate(() => {
  const intro = document.getElementById("omagents-demo-intro")
  if (intro) intro.style.opacity = "0"
})
await page.waitForTimeout(700)

const composer = page.locator('[contenteditable="true"]').last()
await composer.click()
await composer.pressSequentially(PROMPT, { delay: 8 })
await page.waitForTimeout(600)
await composer.press("Enter")
console.log("[demo] prompt sent")

const lanes = await waitFor(async () => {
  const jobs = runtime.board.list().filter((job) => job.description.match(/catalog|notes|board UI/i))
  return jobs.length === 3 ? jobs : undefined
}, "three real subagents")
const longLane = lanes.find((job) => /board UI/i.test(job.description))
console.log("[demo] lanes", lanes.map((job) => `${job.description}:${job.executionState}`).join(", "))

await page.waitForTimeout(1_500)
await still("dsh-chat.png")
await caption("Real DSH subagents: the model started three background lanes")

await page.getByRole("button", { name: "OmAgents", exact: true }).click()
await page.getByRole("heading", { name: "OmAgents Job Board", exact: true }).waitFor()
await page.waitForTimeout(1_200)
await still("dsh-board-running.png")
await page.screenshot({ path: path.join(HERE, "dsh-demo-poster.png") })
await caption("One Job Board for every background lane")
await page.waitForTimeout(1_400)

await caption("Cancel while it runs: the Host decides when it is really cancelled")
const row = page.getByRole("row").filter({ hasText: longLane.description }).first()
await row.getByRole("button", { name: `Cancel ${longLane.description}`, exact: true }).click()
const dialog = page.getByRole("alertdialog")
await dialog.waitFor({ state: "visible" })
await page.waitForTimeout(900)
await dialog.getByRole("button", { name: "Confirm cancellation", exact: true }).click()
await page.waitForTimeout(1_200)
await still("dsh-board-cancelling.png")
await caption("Cancellation stays visible until the child actually exits")
await page.waitForTimeout(800)

await waitFor(
  () => {
    const job = runtime.board.list().find((candidate) => candidate.id === longLane.id)
    return job && job.executionState === "cancelled"
  },
  "cancellation settlement"
)
await waitFor(
  () =>
    runtime.board
      .list()
      .filter((job) => job.description.match(/catalog|notes/i))
      .every((job) => job.executionState === "completed"),
  "completed lanes"
)
await page.waitForTimeout(1_200)

await caption("")
await page.waitForTimeout(400)
await page.getByRole("button", { name: "Finished", exact: true }).click()
await page.waitForTimeout(1_600)
await still("dsh-board-finished.png")
await caption("Completed lanes keep the real child outcome")

// Restart the OmAgents Loader row and reconnect the open page: the Board is
// rebuilt from disk, which is the durability claim this demo makes.
await caption("")
await page.waitForTimeout(400)
const loaderEntry = [...ctx.loader.entries()].find(
  (entry) => entry.options.name === "@omagents/omagents-dsh"
)
await loaderEntry.fiber.dispose()
await ctx.loader.create({ id: loaderEntry.options.id, name: "@omagents/omagents-dsh" })
await ctx.loader.await()
runtime = runtimeOf()
await page.getByRole("button", { name: "OmAgents", exact: true }).click()
await page.getByRole("heading", { name: "OmAgents Job Board", exact: true }).waitFor()
await page.getByRole("button", { name: "Reconnect", exact: true }).click()
await page.waitForTimeout(1_200)

await page.getByRole("button", { name: "All", exact: true }).click()
await page.waitForTimeout(1_200)
await still("dsh-board-reconnected.png")
await caption("Host restarted · Reconnect · the Board is rebuilt from disk")
await page.waitForTimeout(2_400)
console.log(
  "[demo] board after restart",
  runtime.board
    .list()
    .filter((job) => job.description.match(/catalog|notes|board UI/i))
    .map((job) => `${job.description}:${job.executionState}`)
    .join(", ")
)

await context.close()

const coverContext = await browser.newContext({
  viewport: { width: 1600, height: 900 },
  deviceScaleFactor: 2,
})
const coverPage = await coverContext.newPage()
await coverPage.goto(pathToFileURL(path.join(HERE, "cover.html")).href)
await coverPage.evaluate(() => document.fonts.ready)
await coverPage.screenshot({ path: path.join(HERE, "dsh-package-cover.png") })
await coverContext.close()
await browser.close()
await running.shutdown.shutdown(0)

const webm = fs
  .readdirSync(VIDEO_DIR)
  .filter((name) => name.endsWith(".webm"))
  .map((name) => path.join(VIDEO_DIR, name))
  .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
  .pop()
if (!webm) throw new Error("no recorded video was produced")
const trim = Math.max(0, (videoStartedAt - fs.statSync(webm).birthtimeMs) / 1000 - 0.3)

run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-ss",
  trim.toFixed(2),
  "-i",
  webm,
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-crf",
  "21",
  "-preset",
  "medium",
  "-movflags",
  "+faststart",
  path.join(HERE, "dsh-demo.mp4"),
])
run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-ss",
  trim.toFixed(2),
  "-i",
  webm,
  "-vf",
  "fps=12,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
  "-loop",
  "0",
  path.join(HERE, "dsh-demo.gif"),
])
fs.rmSync(VIDEO_DIR, { recursive: true, force: true })
console.log("[demo] wrote dsh-demo.mp4, dsh-demo.gif, poster and stills")