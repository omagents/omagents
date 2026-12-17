// Capture a real Codex 0.178 TUI session for the demo animation.
//
// The TUI runs in a detached tmux session with a dedicated CODEX_HOME that has
// the packed OmAgents plugin installed, so the user's own Codex install and
// sessions are untouched. Frames are captured with `tmux capture-pane -p -e`
// (real SGR colors). Every line in the transcript is what Codex printed.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "../../..")
const CODEX_HOME =
  process.env.OMAGENTS_CODEX_DEMO_HOME || path.join(os.homedir(), ".cache", "omagents-codex-demo")
const CODEX_BIN = process.env.OMAGENTS_CODEX_BIN || "/usr/lib/openai-codex/bin/codex"
const SESSION = `omagents-codex-demo-${process.pid}`
const COLS = 120
const ROWS = 36
const FRAME_MS = 100

const PROMPT =
  "Spawn two background subagents with the multi-agent tools. Give each one the shell command " +
  "`sleep 15; echo lane finished` and ask it for the output. Descriptions: \"Audit MCP config\" " +
  "and \"Review release notes\". Then wait for both and report each output."

const userConfig = JSON.parse(
  fs.readFileSync(path.join(os.homedir(), ".config", "opencode", "opencode.json"), "utf8")
)
const apiKey = process.env.DOOPAI_API_KEY || userConfig.providers.doopai.settings.apiKey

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
  throw new Error(`${label} timed out; last pane:\n${pane(false).slice(-1400)}`)
}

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
  // Pass credentials through the tmux environment rather than the command
  // line, so the key never appears in the process list.
  "-e",
  `CODEX_HOME=${CODEX_HOME}`,
  "-e",
  `DOOPAI_API_KEY=${apiKey}`,
  CODEX_BIN,
])

try {
  // First-run dialogs are answered the same way a user would: trust the
  // project, then trust the installed hooks so the OmAgents hooks run.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const text = pane(false)
    if (/Trust this folder\?/.test(text)) {
      console.log("[capture] trusting demo folder")
      tmux(["send-keys", "-t", SESSION, "Enter"])
      await sleep(1_200)
      continue
    }
    if (/Hooks need review/.test(text)) {
      console.log("[capture] trusting OmAgents hooks")
      tmux(["send-keys", "-t", SESSION, "Down"])
      await sleep(200)
      tmux(["send-keys", "-t", SESSION, "Enter"])
      await sleep(1_200)
      continue
    }
    break
  }

  await waitFor(
    (text) => text.includes("Ask Codex to do anything") && !text.includes("esc to interrupt"),
    "Codex TUI ready"
  )
  console.log("[capture] TUI ready")
  const readyAt = Date.now() - startedAt
  await sleep(1_000)
  capturing = true
  const loop = collect()

  await sleep(1_200)
  tmux(["load-buffer", "-"], { input: PROMPT })
  tmux(["paste-buffer", "-t", SESSION])
  await sleep(700)
  const promptPastedAt = Date.now() - startedAt
  tmux(["send-keys", "-t", SESSION, "Enter"])

  const spawned = await waitFor(
    (text) => /Waiting for \d+ agents?/.test(text) || /Spawned [A-Z][a-z]+/.test(text),
    "subagents spawned",
    120_000
  )
  const spawnedAt = spawned.at - startedAt
  console.log("[capture] spawned at", spawnedAt)
  await sleep(1_600)

  const finished = await waitFor(
    (text) => {
      const reports = (text.match(/lane finished/g) || []).length
      return !text.includes("esc to interrupt") && (reports >= 2 || /Both subagents completed/.test(text))
    },
    "both subagents finished",
    120_000
  )
  const completedAt = finished.at - startedAt
  console.log("[capture] completed at", completedAt)
  await sleep(2_200)

  capturing = false
  await loop

  fs.writeFileSync(
    path.join(HERE, "capture.json"),
    `${JSON.stringify(
      {
        tool: "codex",
        version: spawnSync(CODEX_BIN, ["--version"], { encoding: "utf8" }).stdout.trim(),
        cols: COLS,
        rows: ROWS,
        frameMs: FRAME_MS,
        prompt: PROMPT,
        markers: { readyAt, promptPastedAt, spawnedAt, completedAt },
        frames,
      },
      null,
      0
    )}\n`
  )
  console.log(`[capture] wrote capture.json with ${frames.length} frames`)
} finally {
  tmuxSafe(["kill-session", "-t", SESSION])
}