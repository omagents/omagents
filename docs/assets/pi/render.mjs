import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { chromium } from "playwright"

const outDir = import.meta.dirname
const frameDir = path.join(os.tmpdir(), "omagents-pi-demo-frames")
const chromiumPath = process.env.OMAGENTS_CHROMIUM || "/usr/bin/chromium"
const fps = 20
const gifFps = 12

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" })
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status}`)
  }
}

fs.rmSync(frameDir, { recursive: true, force: true })
fs.mkdirSync(frameDir, { recursive: true })

const browser = await chromium.launch({ headless: true, executablePath: chromiumPath })

try {
  const cover = await browser.newPage({
    viewport: { width: 1600, height: 900 },
    deviceScaleFactor: 2,
  })
  await cover.goto(pathToFileURL(path.join(outDir, "cover.html")).href)
  await cover.evaluate(() => document.fonts.ready)
  await cover.screenshot({ path: path.join(outDir, "pi-package-cover.png") })
  await cover.close()

  const demo = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
  })
  await demo.goto(pathToFileURL(path.join(outDir, "demo.html")).href)
  await demo.addStyleTag({
    content: ".cursor { animation: none !important; opacity: 1 !important; }",
  })
  await demo.evaluate(() => document.fonts.ready)

  await demo.evaluate(() => window.__setTime(16.2))
  await demo.screenshot({ path: path.join(outDir, "pi-demo-poster.png") })

  const duration = await demo.evaluate(() => window.__duration)
  const frames = Math.round(duration * fps)
  for (let i = 0; i < frames; i += 1) {
    await demo.evaluate((value) => window.__setTime(value), i / fps)
    await demo.screenshot({
      path: path.join(frameDir, `frame-${String(i).padStart(4, "0")}.png`),
    })
  }
  console.log(`rendered ${frames} frames`)
} finally {
  await browser.close()
}

run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-framerate",
  String(fps),
  "-i",
  path.join(frameDir, "frame-%04d.png"),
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
  path.join(outDir, "pi-demo.mp4"),
])

run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-framerate",
  String(fps),
  "-i",
  path.join(frameDir, "frame-%04d.png"),
  "-vf",
  `fps=${gifFps},scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`,
  "-loop",
  "0",
  path.join(outDir, "pi-demo.gif"),
])

fs.rmSync(frameDir, { recursive: true, force: true })
console.log("wrote pi-package-cover.png, pi-demo-poster.png, pi-demo.mp4, pi-demo.gif")
