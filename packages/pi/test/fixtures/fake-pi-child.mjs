#!/usr/bin/env node
// Test fixture that speaks the Pi JSONL child protocol without a model.
const mode = process.env.OMAGENTS_PI_FIXTURE_MODE ?? "ok"
const { writeFileSync } = await import("node:fs")

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`)
}

function assistant(content, stopReason, extra = {}) {
  return {
    role: "assistant",
    content,
    stopReason,
    usage: { input: 1, output: 1, totalTokens: 2 },
    ...extra,
  }
}

if (mode === "hang") {
  // On POSIX, ignore SIGTERM so the runner must escalate to SIGKILL. Windows
  // terminates the process on kill("SIGTERM") regardless.
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1000)
} else if (mode === "pidfile") {
  // Records its PID so a test can prove the leader reaped the group after the
  // parent disappeared without a clean settlement.
  process.on("SIGTERM", () => {})
  if (process.env.OMAGENTS_PI_FIXTURE_PIDFILE) {
    writeFileSync(process.env.OMAGENTS_PI_FIXTURE_PIDFILE, `${process.pid}\n`)
  }
  setInterval(() => {}, 1000)
} else if (mode === "silent") {
  emit({ type: "session", version: 3, id: "fixture", cwd: process.cwd() })
  process.exit(0)
} else if (mode === "nonzero") {
  process.exit(3)
} else if (mode === "error-stop") {
  emit({ type: "session", version: 3, id: "fixture", cwd: process.cwd() })
  emit({
    type: "message_end",
    message: assistant([{ type: "text", text: "partial" }], "error", {
      errorMessage: "provider failed",
    }),
  })
  process.exit(0)
} else if (mode === "string-content") {
  emit({ type: "message_end", message: assistant("string result", "stop") })
  process.exit(0)
} else {
  emit({ type: "session", version: 3, id: "fixture", cwd: process.cwd() })
  emit({
    type: "message_end",
    message: { role: "user", content: process.argv[process.argv.length - 1], timestamp: 1 },
  })
  emit({
    type: "message_end",
    message: assistant([{ type: "text", text: "fixture result" }], "stop"),
  })
  emit({ type: "agent_settled", aborted: false })
  process.exit(0)
}
