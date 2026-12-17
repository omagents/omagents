// Render the OpenCode demo from a real TUI capture.
//
// `capture.mjs` runs the real OpenCode 2.5 TUI in tmux and stores every screen
// (with its real SGR colors) in capture.json. This script replays those exact
// frames into demo.html, adds the intro/caption layer, and encodes the MP4, GIF
// and poster. No frame content is hand-written: if a row says "running", the
// TUI printed "running".

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { chromium } from "playwright"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FRAME_DIR = path.join(os.tmpdir(), "omagents-oc-demo-frames")
const INTRO_MS = 2_400
const TAIL_MS = 2_600

const capture = JSON.parse(fs.readFileSync(path.join(HERE, "capture.json"), "utf8"))
const markers = capture.markers
const lastFrame = capture.frames[capture.frames.length - 1]
const duration = lastFrame.t + TAIL_MS

const captions = [
  [INTRO_MS, "A real OpenCode session: ask for two background subagents"],
  [markers.repliedAt, "The model dispatches two native background subagents"],
  [markers.psSentAt, "The session stays usable while both lanes run"],
  [markers.runningAt, "/ps reads the Job Board — real state, real elapsed time"],
  [markers.finishedAt, "Completion notices arrive in the session when each lane really ends"],
  [markers.completedAt, "parallel_status is the authoritative read · npx @omagents/omagents"],
]

function captionAt(ms) {
  if (ms < INTRO_MS) return ""
  let value = captions[0][1]
  for (const [at, text] of captions) if (ms >= at) value = text
  return value
}

function frameAt(ms) {
  let index = 0
  for (let cursor = 0; cursor < capture.frames.length; cursor += 1) {
    if (capture.frames[cursor].t <= ms) index = cursor
    else break
  }
  return capture.frames[index]
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" })
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`)
}

fs.rmSync(FRAME_DIR, { recursive: true, force: true })
fs.mkdirSync(FRAME_DIR, { recursive: true })

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.OMAGENTS_CHROMIUM || "/usr/bin/chromium",
})

async function openDemo(scale) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: scale,
    colorScheme: "dark",
    locale: "en-US",
  })
  const page = await context.newPage()
  await page.goto(pathToFileURL(path.join(HERE, "demo.html")).href, { waitUntil: "load" })
  await page.evaluate(() => document.fonts.ready)
  await page.evaluate(
    (meta) => window.__demo.setMeta(meta),
    `${capture.version} · real TUI capture`
  )
  return { context, page }
}

const { context, page } = await openDemo(1)

let written = 0
for (let ms = 0; ms < duration; ms += 100) {
  const frame = frameAt(ms)
  await page.evaluate(
    ({ ansi, caption, intro }) => {
      window.__demo.setFrame(ansi)
      window.__demo.setCaption(caption)
      window.__demo.showIntro(intro)
    },
    { ansi: frame.ansi, caption: captionAt(ms), intro: ms < INTRO_MS }
  )
  await page.screenshot({ path: path.join(FRAME_DIR, `f${String(written).padStart(5, "0")}.png`) })
  written += 1
}
console.log(`[render] captured ${written} frames for ${(duration / 1000).toFixed(1)}s`)

// Poster: the running Job Board with its caption, without the intro overlay.
const posterAt = markers.runningAt + 1_400
await page.evaluate(
  ({ ansi, caption }) => {
    window.__demo.setFrame(ansi)
    window.__demo.setCaption(caption)
    window.__demo.showIntro(false)
  },
  { ansi: frameAt(posterAt).ansi, caption: "One Job Board for every background lane" }
)
await page.waitForTimeout(450)
await page.screenshot({ path: path.join(HERE, "opencode-demo-poster.png") })

// Board-only still for the cover: the terminal card, no caption layer.
await page.evaluate(
  ({ ansi }) => {
    window.__demo.setFrame(ansi)
    window.__demo.setCaption("")
    window.__demo.showIntro(false)
  },
  { ansi: frameAt(markers.runningAt + 1_400).ansi }
)
await page.waitForTimeout(350)
await page.screenshot({
  path: path.join(HERE, "opencode-board.png"),
  clip: { x: 56, y: 112, width: 1328, height: 718 },
})

await context.close()
await browser.close()

const coverBrowser = await chromium.launch({
  headless: true,
  executablePath: process.env.OMAGENTS_CHROMIUM || "/usr/bin/chromium",
})
const coverContext = await coverBrowser.newContext({
  viewport: { width: 1600, height: 900 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
})
const coverPage = await coverContext.newPage()
await coverPage.goto(pathToFileURL(path.join(HERE, "cover.html")).href, { waitUntil: "load" })
await coverPage.evaluate(() => document.fonts.ready)
await coverPage.waitForTimeout(300)
await coverPage.screenshot({ path: path.join(HERE, "opencode-package-cover.png") })
await coverContext.close()
await coverBrowser.close()

run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-framerate",
  "10",
  "-i",
  path.join(FRAME_DIR, "f%05d.png"),
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-crf",
  "20",
  "-preset",
  "medium",
  "-movflags",
  "+faststart",
  path.join(HERE, "opencode-demo.mp4"),
])
run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-framerate",
  "10",
  "-i",
  path.join(FRAME_DIR, "f%05d.png"),
  "-vf",
  "fps=10,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
  "-loop",
  "0",
  path.join(HERE, "opencode-demo.gif"),
])
fs.rmSync(FRAME_DIR, { recursive: true, force: true })
console.log("[render] wrote mp4, gif, poster, board still and package cover")