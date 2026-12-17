// Capture a real OpenCode 2.5 TUI session for the demo animation.
//
// The TUI runs in a detached tmux session with isolated XDG_DATA_HOME and
// XDG_CONFIG_HOME directories, so the Job Board starts empty, only this working
// tree's plugin loads, and the user's own storage and configuration are
// untouched. The provider block is copied into a 0600 temporary config so the
// real model route works; the temporary config is deleted when the capture
// finishes. Frames are captured with `tmux capture-pane -p -e`, which preserves
// the real SGR colors. Nothing in the transcript is written by hand: every
// frame is what the TUI actually displayed.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "../../..")
const DATA_HOME = path.join("/tmp", "omagents-oc-demo-data")
const CONFIG_HOME = path.join("/tmp", "omagents-oc-demo-config")
const SESSION = `omagents-oc-demo-${process.pid}`
const COLS = 120
const ROWS = 36
const FRAME_MS = 100

const PROMPT =
  'Start two background subagents. For each one, run the shell command `sleep 20; echo lane finished` and reply with the output. Descriptions: "Audit MCP config" and "Review release notes". Reply as soon as both are started; do not wait for them.'

const FINISHED_PROMPT =
  'Call the parallel_status tool for this session and print every job it returns as a Markdown table with exactly these columns: Alias | Agent | Status | Elapsed | Description. Include finished jobs. Reply with only the table.'

function tmux(args, options = {}) {
  const result = spawnSync("tmux", args, { encoding: "utf8", ...options })
  if (result.status !== 0) {
    throw new Error(`tmux ${args.join(" ")} failed: ${result.stderr || result.stdout}`)
  }
  return result.stdout
}

function tmuxSafe(args) {
  spawnSync("tmux", args, { stdio: "ignore" })
}

function pane(escapes) {
  return tmux(["capture-pane", "-p", ...(escapes ? ["-e"] : []), "-t", SESSION])
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, label, timeout = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const text = pane(false)
    if (check(text)) return { text, at: Date.now() }
    await sleep(250)
  }
  throw new Error(`${label} timed out; last pane:\n${pane(false).slice(-1200)}`)
}

const BOARD = path.join(DATA_HOME, "opencode", "storage", "omagents", "job-board.json")

function boardJobs() {
  try {
    return JSON.parse(fs.readFileSync(BOARD, "utf8")).jobs ?? []
  } catch {
    return []
  }
}

async function waitForBoard(check, label, timeout = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const jobs = boardJobs()
    if (check(jobs)) return { jobs, at: Date.now() }
    await sleep(250)
  }
  throw new Error(`${label} timed out; last board: ${JSON.stringify(boardJobs())}`)
}

function pressEnter(times = 1) {
  for (let index = 0; index < times; index += 1) tmux(["send-keys", "-t", SESSION, "C-m"])
}

// The capture runs with its own config and data homes: the project-local plugin
// is the only plugin that loads, the Job Board starts empty, and the user's own
// config, storage and credentials stay untouched. The provider block is copied
// into a temporary 0600 config so the real model route works; the key is never
// printed, and the temporary config is deleted when the capture finishes.
const userConfig = JSON.parse(
  fs.readFileSync(path.join(os.homedir(), ".config", "opencode", "opencode.json"), "utf8")
)
fs.rmSync(DATA_HOME, { recursive: true, force: true })
fs.mkdirSync(DATA_HOME, { recursive: true })
fs.rmSync(CONFIG_HOME, { recursive: true, force: true })
fs.mkdirSync(path.join(CONFIG_HOME, "opencode"), { recursive: true })
fs.writeFileSync(
  path.join(CONFIG_HOME, "opencode", "cli.json"),
  `${JSON.stringify({ theme: { name: "tokyonight" }, tabs: { mode: "off" } }, null, 2)}\n`
)
fs.writeFileSync(
  path.join(CONFIG_HOME, "opencode", "opencode.json"),
  `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      model: userConfig.model,
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      providers: userConfig.providers,
    },
    null,
    2
  )}\n`,
  { mode: 0o600 }
)
tmuxSafe(["kill-session", "-t", SESSION])

tmux([
  "new-session",
  "-d",
  "-s",
  SESSION,
  "-c",
  REPO,
  "-x",
  String(COLS),
  "-y",
  String(ROWS),
  `env XDG_DATA_HOME=${DATA_HOME} XDG_CONFIG_HOME=${CONFIG_HOME} opencode --standalone`,
])

const startedAt = Date.now()
const frames = []
let capturing = false

async function collect() {
  while (capturing) {
    const at = Date.now() - startedAt
    try {
      frames.push({ t: at, ansi: pane(true) })
    } catch {
      return
    }
    await sleep(FRAME_MS)
  }
}

try {
  const ready = await waitFor(
    (text) => text.includes("ctrl+p commands") && !text.includes("esc interrupt"),
    "TUI ready"
  )
  console.log("[capture] TUI ready")
  const readyAt = ready.at - startedAt
  capturing = true
  const loop = collect()

  await sleep(1_200)

  tmux(["load-buffer", "-"], { input: PROMPT })
  tmux(["paste-buffer", "-t", SESSION])
  await sleep(700)
  const promptPastedAt = Date.now() - startedAt
  pressEnter(1)

  // The board is the authoritative sign that the model really dispatched two
  // native background subagents, not that it merely described them.
  await waitForBoard((jobs) => jobs.length >= 2, "two dispatched subagents")
  await waitFor(
    (text) => text.includes("ctrl+p commands") && !text.includes("esc interrupt"),
    "model reply"
  )
  const repliedAt = Date.now() - startedAt
  console.log("[capture] reply at", repliedAt)
  await sleep(1_000)

  tmux(["send-keys", "-t", SESSION, "/ps"])
  await sleep(500)
  pressEnter(1)
  await sleep(500)
  pressEnter(1)
  const psSentAt = Date.now() - startedAt

  await waitFor(
    (text) =>
      !text.includes("esc interrupt") &&
      new RegExp(`[│|]\\s*gen-\\d+\\s*[│|]`).test(text) &&
      /running/i.test(text),
    "running Job Board table"
  )
  const runningAt = Date.now() - startedAt
  console.log("[capture] running table at", runningAt)
  await sleep(2_200)

  await waitForBoard(
    (jobs) =>
      jobs.every((job) => job.executionState !== "running") &&
      jobs.filter((job) => job.executionState === "completed").length >= 2,
    "both subagents finished",
    90_000
  )
  await waitFor((text) => !text.includes("esc interrupt"), "settled transcript")
  const finishedAt = Date.now() - startedAt
  console.log("[capture] both finished at", finishedAt)
  await sleep(1_200)

  tmux(["load-buffer", "-"], { input: FINISHED_PROMPT })
  tmux(["paste-buffer", "-t", SESSION])
  await sleep(600)
  pressEnter(1)
  const ps2SentAt = Date.now() - startedAt

  await waitFor(
    (text) =>
      !text.includes("esc interrupt") &&
      new RegExp(`[│|]\\s*gen-\\d+\\s*[│|]`).test(text) &&
      /completed/i.test(text),
    "completed Job Board table"
  )
  const completedAt = Date.now() - startedAt
  console.log("[capture] completed table at", completedAt)
  await sleep(2_200)

  capturing = false
  await loop

  fs.writeFileSync(
    path.join(HERE, "capture.json"),
    `${JSON.stringify(
      {
        tool: "opencode",
        version: spawnSync("opencode", ["--version"], { encoding: "utf8" }).stdout.trim(),
        cols: COLS,
        rows: ROWS,
        frameMs: FRAME_MS,
        prompt: PROMPT,
        markers: {
          readyAt,
          promptPastedAt,
          repliedAt,
          psSentAt,
          runningAt,
          finishedAt,
          ps2SentAt,
          completedAt,
        },
        frames,
      },
      null,
      0
    )}\n`
  )
  console.log(`[capture] wrote capture.json with ${frames.length} frames`)
} finally {
  tmuxSafe(["kill-session", "-t", SESSION])
  fs.rmSync(CONFIG_HOME, { recursive: true, force: true })
}