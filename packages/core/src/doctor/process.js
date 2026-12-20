import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { detectVenvDrift, readVenvConfig } from "../../hooks/python-env.js"

export class DoctorProbeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = "DoctorProbeError"
    this.code = code
    if (options.status) this.status = options.status
    if (options.fallbackAvailable !== undefined) {
      this.fallbackAvailable = options.fallbackAvailable
    }
  }
}

export function timeoutError(timeoutMs) {
  return new DoctorProbeError("DOCTOR_TIMEOUT", `Probe exceeded ${timeoutMs} ms`, {
    status: "unavailable",
  })
}

export function cancellationError(reason) {
  return new DoctorProbeError("DOCTOR_CANCELLED", "Probe was cancelled", {
    cause: reason,
    status: "not_checked",
  })
}

function abortReason(signal) {
  if (signal?.reason?.code === "DOCTOR_TIMEOUT") return signal.reason
  if (signal?.reason?.code === "DOCTOR_CANCELLED") return signal.reason
  return cancellationError(signal?.reason)
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal)
}

function appendBounded(current, chunk, maximum) {
  return current.length >= maximum ? current : `${current}${chunk}`.slice(0, maximum)
}

const PROCESS_TREE_STOPS = new WeakMap()

function commandUnavailable(command) {
  return new DoctorProbeError(
    "DOCTOR_COMMAND_UNAVAILABLE",
    `Command has no safely resolved JavaScript entry: ${command}`,
    { status: "unavailable" }
  )
}

function resolveNpxCommand(args, { env, platform, execPath }) {
  const executableDirectory = path.dirname(execPath)
  const npmExecPath = env.npm_execpath
  const candidates = [
    typeof npmExecPath === "string" && /npx-cli\.[cm]?js$/i.test(npmExecPath) ? npmExecPath : null,
    typeof npmExecPath === "string" && /npm-cli\.[cm]?js$/i.test(npmExecPath)
      ? npmExecPath.replace(/npm-cli(\.[cm]?js)$/i, "npx-cli$1")
      : null,
    path.join(executableDirectory, "node_modules", "npm", "bin", "npx-cli.js"),
    path.resolve(executableDirectory, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),
    path.resolve(executableDirectory, "..", "node_modules", "npm", "bin", "npx-cli.js"),
  ]
  const npxCli = candidates.find((candidate) => candidate && fs.existsSync(candidate))
  if (npxCli) return [execPath, npxCli, ...args]
  if (platform === "win32") throw commandUnavailable("npx")
  return ["npx", ...args]
}

function windowsShimCandidates(command, env) {
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return /\.(?:cmd|bat)$/i.test(command) ? [command] : []
  }
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ""
  return pathValue
    .split(";")
    .filter(Boolean)
    .map((directory) => path.join(directory, `${command}.cmd`))
}

function resolveWindowsJavaScriptShim(shimPath) {
  let source
  try {
    source = fs.readFileSync(shimPath, "utf8")
  } catch {
    return null
  }
  const match = source.match(/%(?:~dp0|dp0%)[\\/]([^"\r\n]+?\.[cm]?js)/i)
  if (!match) return null
  const target = path.resolve(path.dirname(shimPath), ...match[1].split(/[\\/]+/))
  return fs.existsSync(target) ? target : null
}

/** Resolve Windows npm shims to JavaScript; no batch file is ever spawned. */
export function resolveProcessCommand(
  command,
  args,
  { env = process.env, platform = process.platform, execPath = process.execPath } = {}
) {
  if (command === "npx" || command === "npx.cmd") {
    return resolveNpxCommand(args, { env, platform, execPath })
  }
  if (platform !== "win32") return [command, ...args]
  if (/\.[cm]?js$/i.test(command) && fs.existsSync(command)) return [execPath, command, ...args]

  const shims = windowsShimCandidates(command, env)
  let foundBatch = false
  for (const shim of shims) {
    if (!fs.existsSync(shim)) continue
    foundBatch = true
    const entry = resolveWindowsJavaScriptShim(shim)
    if (entry) return [execPath, entry, ...args]
  }
  if (foundBatch || /\.(?:cmd|bat)$/i.test(command)) throw commandUnavailable(command)
  // Bare commands may still resolve to real .exe files through CreateProcess.
  return [command, ...args]
}

function signalPosixTree(child, force) {
  try {
    process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM")
  } catch {
    try {
      child.kill(force ? "SIGKILL" : "SIGTERM")
    } catch {
      // The tree exited between the liveness check and signal delivery.
    }
  }
}

function runTaskkill(child, force, spawnImpl, deadline) {
  const args = ["/pid", String(child.pid), "/t", ...(force ? ["/f"] : [])]
  const killer = spawnImpl("taskkill", args, {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  })
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        try {
          killer.kill?.("SIGKILL")
        } catch {
          // The bounded cleanup deadline expires even if taskkill cannot be stopped.
        }
        finish()
      },
      Math.max(1, deadline - Date.now())
    )
    killer.once("error", () => {
      try {
        child.kill(force ? "SIGKILL" : "SIGTERM")
      } catch {
        // The leader may already have exited; taskkill still received the tree request.
      }
      finish()
    })
    killer.once("close", finish)
  })
}

function posixTreeAlive(child) {
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    return error.code !== "ESRCH"
  }
}

/**
 * Stop a complete process tree once. Escalation survives leader close, Windows
 * taskkill is awaited, and settlement waits for cleanup or a bounded deadline.
 */
export function stopProcessTree(
  child,
  {
    platform = process.platform,
    spawnImpl = spawn,
    graceMs = 250,
    cleanupDeadlineMs = 1200,
    pollMs = 10,
  } = {}
) {
  if (!child?.pid) return Promise.resolve()
  if (PROCESS_TREE_STOPS.has(child)) return PROCESS_TREE_STOPS.get(child)

  const cleanup = (async () => {
    const deadline = Date.now() + cleanupDeadlineMs
    let forcePromise
    const forceTimer = setTimeout(
      () => {
        forcePromise =
          platform === "win32"
            ? runTaskkill(child, true, spawnImpl, deadline)
            : Promise.resolve(signalPosixTree(child, true))
      },
      Math.max(0, Math.min(graceMs, cleanupDeadlineMs))
    )

    const initial =
      platform === "win32"
        ? runTaskkill(child, false, spawnImpl, deadline)
        : Promise.resolve(signalPosixTree(child, false))
    await Promise.race([
      initial,
      new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()))),
    ])

    while (Date.now() < deadline) {
      if (forcePromise) {
        await Promise.race([
          forcePromise,
          new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()))),
        ])
        if (platform === "win32") return
        if (!posixTreeAlive(child)) return
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(1, Math.min(pollMs, deadline - Date.now())))
      )
    }
    clearTimeout(forceTimer)
  })()
  PROCESS_TREE_STOPS.set(child, cleanup)
  return cleanup
}

/** Run a local process without a shell, with output limits and cancellation. */
export function runBoundedProcess(
  command,
  args,
  { signal, timeoutMs = 5000, env = process.env, cwd, input, maxOutputBytes = 1024 * 1024 } = {}
) {
  throwIfAborted(signal)
  return new Promise((resolve, reject) => {
    let settled = false
    let stdout = ""
    let stderr = ""
    let stopReason = null
    let cleanup = null
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    })

    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      callback(value)
    }
    const stop = (reason) => {
      if (stopReason) return
      stopReason = reason
      cleanup = stopProcessTree(child)
    }
    const finishAfterCleanup = (error) => {
      Promise.resolve(cleanup).then(() => finish(reject, error))
    }
    const onAbort = () => stop(abortReason(signal))
    const timer = setTimeout(() => stop(timeoutError(timeoutMs)), timeoutMs)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout = appendBounded(stdout, chunk, maxOutputBytes)
    })
    child.stderr.on("data", (chunk) => {
      stderr = appendBounded(stderr, chunk, maxOutputBytes)
    })
    child.on("error", (error) => {
      if (stopReason) finishAfterCleanup(stopReason)
      else finish(reject, error)
    })
    child.on("close", (code, childSignal) => {
      if (stopReason) return finishAfterCleanup(stopReason)
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      cleanup ??= stopProcessTree(child)
      Promise.resolve(cleanup).then(() =>
        finish(resolve, { code: code ?? 1, signal: childSignal, stdout, stderr })
      )
    })
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
}

export function createCommandVersionProbe({
  command,
  args = ["--version"],
  env,
  cwd,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  if (!command) throw new TypeError("createCommandVersionProbe requires a command")
  return async ({ signal, timeoutMs }) => {
    let result
    try {
      const [resolvedCommand, ...resolvedArgs] = resolveProcessCommand(command, args, {
        env,
        platform,
        execPath,
      })
      result = await runBoundedProcess(resolvedCommand, resolvedArgs, {
        signal,
        timeoutMs,
        env,
        cwd,
        maxOutputBytes: 64 * 1024,
      })
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new DoctorProbeError("HOST_UNAVAILABLE", `Host command is unavailable: ${command}`, {
          status: "unavailable",
        })
      }
      throw error
    }
    if (result.code !== 0) {
      throw new DoctorProbeError(
        "HOST_VERSION_FAILED",
        `Host version command exited with code ${result.code}`,
        { status: "unavailable" }
      )
    }
    const version = result.stdout.trim().split(/\r?\n/, 1)[0]?.trim()
    if (!version) {
      throw new DoctorProbeError("HOST_VERSION_EMPTY", "Host version command returned no version", {
        status: "unavailable",
      })
    }
    return version
  }
}

const PYTHON_PROBE = `
import importlib
import json
import sys
import sysconfig
imports = json.loads(sys.argv[1])
import_results = {}
for name in imports:
    try:
        importlib.import_module(name)
        import_results[name] = True
    except Exception:
        import_results[name] = False
print(json.dumps({
    "version": ".".join(str(part) for part in sys.version_info[:3]),
    "executable": sys.executable,
    "prefix": sys.prefix,
    "basePrefix": sys.base_prefix,
    "purelib": sysconfig.get_path("purelib"),
    "platlib": sysconfig.get_path("platlib"),
    "sysPath": sys.path,
    "imports": import_results,
}))
`

export function createPythonProbe({
  interpreter,
  imports = ["jinja2"],
  env,
  cwd,
  runProcess = runBoundedProcess,
  fileSystem = fs,
} = {}) {
  if (!interpreter) throw new TypeError("createPythonProbe requires an interpreter")
  return async ({ signal, timeoutMs }) => {
    const childEnv = { ...(env ?? process.env), PYTHONDONTWRITEBYTECODE: "1" }
    const result = await runProcess(
      interpreter,
      ["-I", "-B", "-c", PYTHON_PROBE, JSON.stringify(imports)],
      { signal, timeoutMs, env: childEnv, cwd, maxOutputBytes: 256 * 1024 }
    )
    if (result.code !== 0) {
      throw new DoctorProbeError("PYTHON_PROBE_FAILED", "Python interpreter inspection failed")
    }
    let inspected
    try {
      inspected = JSON.parse(result.stdout)
    } catch {
      throw new DoctorProbeError("PYTHON_PROBE_INVALID", "Python interpreter returned invalid JSON")
    }
    const missingImports = Object.entries(inspected.imports ?? {})
      .filter(([, available]) => !available)
      .map(([name]) => name)
    // A venv whose interpreter moved on still starts, so the drift is reported as
    // evidence instead of a bare probe failure: it is the documented reason why
    // pip and every installed package appear to be missing.
    const venvPath = path.dirname(path.dirname(interpreter))
    const config = readVenvConfig(venvPath, fileSystem)
    const drift = detectVenvDrift({
      venvPath,
      info: {
        version: inspected.version,
        majorMinor: String(inspected.version ?? "")
          .split(".")
          .slice(0, 2)
          .join("."),
      },
      config,
    })
    return {
      status: missingImports.length || drift ? "fail" : "pass",
      evidence: {
        interpreter,
        executable: inspected.executable,
        version: inspected.version,
        prefix: inspected.prefix,
        basePrefix: inspected.basePrefix,
        imports: inspected.imports ?? {},
        missingImports,
        ...(drift
          ? {
              drift: {
                code: drift.code,
                declaredVersion: drift.declaredVersion,
                actualVersion: drift.actualVersion,
              },
            }
          : {}),
        sitePaths: {
          purelib: inspected.purelib,
          platlib: inspected.platlib,
          sysPath: inspected.sysPath ?? [],
        },
      },
      remediation: drift
        ? `The venv interpreter no longer matches the environment it was created with. OmAgents repoints it on the next Python-using request when the recorded interpreter still exists; to repair it now regenerate the environment with: ${drift.remedy}`
        : missingImports.length
          ? "Install the missing imports explicitly with the documented Python environment workflow; diagnosis does not modify the environment."
          : null,
    }
  }
}
