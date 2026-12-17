import { spawn as spawnProcess } from "node:child_process"
import fs from "node:fs"

const BUN_VIRTUAL_PATH = /(^|[\\/])\$bunfs([\\/]|$)/

/**
 * Pi's bundled subagent example re-invokes the running script when possible and
 * falls back to the `pi` binary for a Bun single-file build, where the script
 * path is virtual and cannot be spawned.
 */
export function resolvePiInvocation({
  execPath = process.execPath,
  scriptPath = process.argv[1],
  exists = fs.existsSync,
} = {}) {
  if (scriptPath && !BUN_VIRTUAL_PATH.test(scriptPath) && exists(scriptPath)) {
    return { command: execPath, prefixArgs: [scriptPath] }
  }
  return { command: "pi", prefixArgs: [] }
}

export function buildChildArgs({ prompt, model, thinking } = {}) {
  const args = ["--mode", "json", "-p", "--no-session"]

  const modelSpec =
    typeof model === "string"
      ? model
      : model && typeof model === "object"
        ? [model.provider, model.id].filter(Boolean).join("/")
        : ""
  if (modelSpec) args.push("--model", modelSpec)
  if (thinking) args.push("--thinking", String(thinking))

  args.push("--", String(prompt ?? ""))
  return args
}

function assistantText(message) {
  const content = message?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("")
  }
  return ""
}

/**
 * Start real background `pi` child sessions in JSON print mode.
 *
 * The child is a normal Pi session with its own context. Completion is decided
 * by the child's authoritative `message_end` and exit status, never by
 * inactivity. `cancel()` sends SIGTERM and escalates to SIGKILL after the
 * timeout; only the child's exit settles the job as cancelled.
 */
export function createChildRunner({
  spawn = spawnProcess,
  env = process.env,
  execPath = process.execPath,
  scriptPath = process.argv[1],
  killTimeoutMs = 5000,
} = {}) {
  const invocation = resolvePiInvocation({ execPath, scriptPath })

  return {
    start({ description, prompt, cwd, model, thinking, onEvent, onExit } = {}) {
      const child = spawn(
        invocation.command,
        [...invocation.prefixArgs, ...buildChildArgs({ prompt, model, thinking })],
        {
          cwd,
          env: { ...env, OMAGENTS_PI_ROLE: "subagent" },
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        }
      )

      let buffer = ""
      let stderr = ""
      let lastAssistant
      let usage
      let stopError
      let cancelRequested = false
      let killTimer
      let settled = false

      function settle(event) {
        if (settled) return
        settled = true
        if (killTimer) clearTimeout(killTimer)
        onExit?.(event)
      }

      function onRecord(record) {
        if (record?.type !== "message_end") return
        onEvent?.(record)
        const message = record.message
        if (message?.role !== "assistant") return
        lastAssistant = message
        if (message.usage) usage = message.usage
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          stopError = message.errorMessage || `Child stopped with stopReason ${message.stopReason}`
        }
      }

      child.stdout?.setEncoding("utf8")
      child.stdout?.on("data", (chunk) => {
        buffer += chunk
        let index = buffer.indexOf("\n")
        while (index !== -1) {
          const line = buffer.slice(0, index).replace(/\r$/, "")
          buffer = buffer.slice(index + 1)
          if (line.trim()) {
            try {
              onRecord(JSON.parse(line))
            } catch {
              // A malformed line cannot settle the job; remaining lines still parse.
            }
          }
          index = buffer.indexOf("\n")
        }
      })

      child.stderr?.setEncoding("utf8")
      child.stderr?.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-4000)
      })

      child.on("error", (error) => {
        settle({ state: "failed", error: { code: "SPAWN_FAILED", message: error.message } })
      })

      child.on("exit", (code, signal) => {
        if (cancelRequested) {
          settle({ state: "cancelled", ...(usage ? { usage } : {}) })
          return
        }
        if (stopError) {
          settle({
            state: "failed",
            error: { code: "CHILD_STOPPED", message: stopError },
            ...(usage ? { usage } : {}),
          })
          return
        }
        if (code !== 0 || signal) {
          settle({
            state: "failed",
            error: {
              code: "CHILD_EXIT",
              message: `Child exited with ${signal ? `signal ${signal}` : `status ${code}`}${stderr ? `: ${stderr.trim()}` : ""}`,
            },
            ...(usage ? { usage } : {}),
          })
          return
        }
        const text = assistantText(lastAssistant)
        if (!text) {
          settle({
            state: "failed",
            error: {
              code: "EMPTY_RESULT",
              message: "Child exited with no final assistant response",
            },
            ...(usage ? { usage } : {}),
          })
          return
        }
        settle({ state: "completed", resultSummary: text, ...(usage ? { usage } : {}) })
      })

      return {
        cancel() {
          if (settled || cancelRequested) return
          cancelRequested = true
          child.kill("SIGTERM")
          killTimer = setTimeout(() => {
            if (!settled) child.kill("SIGKILL")
          }, killTimeoutMs)
          killTimer.unref?.()
        },
      }
    },
  }
}
