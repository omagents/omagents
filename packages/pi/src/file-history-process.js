import { spawn as spawnProcess } from "node:child_process"

import { buildRestrictedEnv } from "@omagents/core"

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024
const FORCE_KILL_DELAY_MS = 5000

/**
 * Build the environment for one private Git child. Inherited repository and
 * config selectors never survive; every value the child needs is fixed here.
 */
export function buildGitEnvironment(baseEnv = process.env, platform = process.platform) {
  const restricted = buildRestrictedEnv({ base: baseEnv, allow: [], platform })
  const env = {}
  for (const [name, value] of Object.entries(restricted)) {
    if (name.toUpperCase().startsWith("GIT_")) continue
    env[name] = value
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "omagents-pi",
    GIT_AUTHOR_EMAIL: "omagents-pi@localhost",
    GIT_COMMITTER_NAME: "omagents-pi",
    GIT_COMMITTER_EMAIL: "omagents-pi@localhost",
  }
}

/**
 * Run one short-lived command without a shell, keeping stderr/stdout as raw
 * Buffers and supporting bounded stdin. `pi.exec` cannot set env, feed stdin,
 * or preserve arbitrary bytes, so file-history Git never uses it.
 */
export function runProcess(
  command,
  args,
  {
    cwd,
    env = process.env,
    input,
    timeoutMs = 60000,
    maxBuffer = DEFAULT_MAX_BUFFER,
    signal,
    spawn = spawnProcess,
  } = {}
) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      })
    } catch (error) {
      const message = Buffer.from(error?.message ?? String(error))
      resolve({
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: message,
        killed: false,
        truncated: false,
      })
      return
    }

    const stdoutChunks = []
    const stderrChunks = []
    let outputBytes = 0
    let truncated = false
    let killed = false
    let settled = false
    let timeoutTimer
    let killTimer

    const signalTree = (signal) => {
      try {
        if (process.platform === "win32") {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          })
          killer.on("error", () => {})
          return
        }
        if (child.pid) {
          process.kill(-child.pid, signal)
          return
        }
      } catch {
        // Fall through to the direct child when the process group is gone.
      }
      try {
        child.kill(signal)
      } catch {
        // The child may already be gone.
      }
    }

    const terminate = () => {
      if (killed) return
      killed = true
      signalTree("SIGTERM")
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) signalTree("SIGKILL")
      }, FORCE_KILL_DELAY_MS)
      killTimer.unref?.()
    }

    const collect = (chunks) => (chunk) => {
      if (truncated) return
      const remaining = maxBuffer - outputBytes
      if (chunk.length > remaining) {
        truncated = true
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining))
          outputBytes += remaining
        }
        try {
          child.stdout?.destroy()
          child.stderr?.destroy()
        } catch {
          // Ignore pipe teardown races.
        }
        terminate()
        return
      }
      chunks.push(chunk)
      outputBytes += chunk.length
    }

    child.stdout?.on("data", collect(stdoutChunks))
    child.stderr?.on("data", collect(stderrChunks))
    // A child may exit before a large stdin write completes. Without this
    // listener an EPIPE becomes an uncaught exception in the host process.
    child.stdin?.on("error", () => {})
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(killTimer)
      signal?.removeEventListener("abort", abort)
      resolve({
        code: 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.from(error?.message ?? String(error)),
        killed,
        truncated,
      })
    })
    child.on("close", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(killTimer)
      signal?.removeEventListener("abort", abort)
      const exitCode = typeof code === "number" ? code : signal ? 1 : 1
      resolve({
        code: truncated && exitCode === 0 ? 1 : exitCode,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        killed,
        truncated,
      })
    })

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(terminate, timeoutMs)
      timeoutTimer.unref?.()
    }
    const abort = () => terminate()
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
    }
    try {
      if (input !== undefined && input !== null) child.stdin?.end(input)
      else child.stdin?.end()
    } catch {
      // A child that exited before stdin write is handled by close/error.
    }
  })
}
