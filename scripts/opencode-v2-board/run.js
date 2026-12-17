import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:net"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { startFakeModel } from "./fake-model.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPOSITORY = path.resolve(HERE, "../..")
const EXPECTED_VERSION = "opencode v2.5.1"
function testTimeout(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}
const STARTUP_TIMEOUT_MS = testTimeout("OMAGENTS_V2_TEST_STARTUP_TIMEOUT_MS", 30_000)
const SCENARIO_TIMEOUT_MS = testTimeout("OMAGENTS_V2_TEST_SCENARIO_TIMEOUT_MS", 60_000)
const OVERALL_TIMEOUT_MS = testTimeout("OMAGENTS_V2_TEST_OVERALL_TIMEOUT_MS", 15 * 60_000)
const MCP_NAMES = [
  "agentmemory",
  "codegraph",
  "context7",
  "websearch",
  "grep_app",
  "github",
  "keenable",
  "youdotcom",
]

function fail(message) {
  throw new Error(message)
}

function opencodeTemporaryParent({
  platform = process.platform,
  temporaryDirectory = tmpdir(),
} = {}) {
  return platform === "linux" ? "/tmp/opencode" : path.join(temporaryDirectory, "opencode")
}

function exactHostVersion(binary) {
  const result = spawnSync(binary, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  })
  if (result.error) fail(`Unable to execute ${binary}: ${result.error.message}`)
  if (result.status !== 0) {
    fail(`Host version command failed (${result.status}): ${result.stderr || result.stdout}`)
  }
  const version = (result.stdout || "").trim()
  if (version !== EXPECTED_VERSION) {
    fail(`OpenCode 2.5.1 is required; ${binary} reported ${JSON.stringify(version)}`)
  }
  return version
}

function isolatedEnvironment(root, modelUrl) {
  const home = path.join(root, "home")
  const environment = {}
  const processEssentials = [
    "PATH",
    "Path",
    "PATHEXT",
    "COMSPEC",
    "ComSpec",
    "OS",
    "SYSTEMROOT",
    "SystemRoot",
    "SYSTEMDRIVE",
    "SystemDrive",
    "WINDIR",
    "windir",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
  ]
  for (const key of processEssentials) {
    if (process.env[key] !== undefined) environment[key] = process.env[key]
  }
  Object.assign(environment, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
    TMPDIR: path.join(root, "temp"),
    TEMP: path.join(root, "temp"),
    TMP: path.join(root, "temp"),
    OMAGENTS_SEARCH_PROVIDER: "auto",
    OMAGENTS_V2_FIXTURE_EVIDENCE: path.join(root, "evidence", "fixture.jsonl"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    OPENCODE_SERVER_PASSWORD: "offline-server-password",
    OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true",
    PIP_NO_INDEX: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_RETRIES: "0",
    npm_config_offline: "true",
    NPM_CONFIG_OFFLINE: "true",
    npm_config_update_notifier: "false",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ANTHROPIC_API_KEY: "offline-dummy-key",
  })
  environment.ANTHROPIC_BASE_URL = `${modelUrl}/v1`
  for (const directory of [
    home,
    environment.XDG_CONFIG_HOME,
    environment.XDG_DATA_HOME,
    environment.XDG_CACHE_HOME,
    environment.XDG_STATE_HOME,
    environment.TMPDIR,
    path.join(root, "project"),
    path.join(root, "evidence"),
  ]) {
    mkdirSync(directory, { recursive: true })
  }
  return environment
}

function writeConfiguration(environment, modelUrl) {
  const mcp = {}
  for (const name of MCP_NAMES) {
    mcp[name] = {
      type: "local",
      command: [process.execPath, path.join(HERE, "fixture-mcp.js")],
      environment: { OMAGENTS_OFFLINE_MCP: name },
      enabled: true,
    }
  }
  const root = path.dirname(environment.HOME)
  const pluginEntries = [
    path.join(REPOSITORY, "packages", "opencode", "src", "index.js"),
    path.join(HERE, "fixture-plugin.js"),
  ]
  const plugins = pluginEntries.map((entry, index) => {
    const directory = path.join(root, "plugins", String(index))
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      path.join(directory, "package.json"),
      `${JSON.stringify({ name: `offline-plugin-${index}`, type: "module", main: "index.js" })}\n`
    )
    writeFileSync(
      path.join(directory, "index.js"),
      `export { default } from ${JSON.stringify(pathToFileURL(entry).href)}\n`
    )
    return directory
  })
  const config = {
    autoupdate: false,
    websearch: false,
    plugins,
    model: { providerID: "offline", model: "fixture-model" },
    providers: {
      offline: {
        package: "@opencode/ai/providers/anthropic-compatible",
        settings: {
          baseURL: `${modelUrl}/v1`,
          apiKey: "offline-dummy-key",
        },
        models: { "fixture-model": { name: "Offline Fixture" } },
      },
    },
    mcp,
  }
  const configDirectory = path.join(environment.XDG_CONFIG_HOME, "opencode")
  mkdirSync(configDirectory, { recursive: true })
  const configPath = path.join(configDirectory, "opencode.json")
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  return configPath
}

async function reservePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

function boundedAppender(filePath) {
  let size = 0
  return (chunk) => {
    if (size >= 2_000_000) return
    const text = chunk.toString()
    size += text.length
    appendFileSync(filePath, text)
  }
}

function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    if (error.code === "EPERM") return true
    throw error
  }
}

async function waitForProcessGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (processGroupAlive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}

const WINDOWS_COMMAND_TIMEOUT_MS = 5_000
const WINDOWS_VERIFICATION_TIMEOUT_MS = 5_000
const WINDOWS_VERIFICATION_CYCLES = 8

function boundedCommandTimeout(timeoutMs) {
  const value = Math.floor(Number(timeoutMs))
  if (!Number.isFinite(value) || value <= 0) {
    fail(`Invalid bounded process command timeout: ${timeoutMs}`)
  }
  return Math.min(value, WINDOWS_COMMAND_TIMEOUT_MS)
}

function processCommandProblem(label, result) {
  if (result?.error) return `${label} failed: ${result.error.message}`
  if (!result || !Number.isInteger(result.status)) {
    return `${label} returned no valid exit status`
  }
  if (result.status === 0) return null
  const output = `${result.stderr || ""}${result.stdout || ""}`.trim().slice(0, 1_000)
  return `${label} exited ${result.status}${output ? `: ${output}` : ""}`
}

function taskkillTree(pid, force, timeoutMs = WINDOWS_COMMAND_TIMEOUT_MS) {
  return spawnSync("taskkill", ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])], {
    encoding: "utf8",
    windowsHide: true,
    timeout: boundedCommandTimeout(timeoutMs),
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  })
}

function windowsProcessSnapshot(timeoutMs = WINDOWS_COMMAND_TIMEOUT_MS) {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      '$ErrorActionPreference = "Stop"; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: boundedCommandTimeout(timeoutMs),
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    }
  )
  const problem = processCommandProblem("Windows process inspection", result)
  if (problem) fail(problem)
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    fail(`Windows process inspection returned malformed JSON: ${error.message}`)
  }
  const records = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : null
  if (!records) fail("Windows process inspection returned no process records")
  return records.map((record) => {
    const processID = Number(record.ProcessId)
    const parentID = Number(record.ParentProcessId)
    if (!Number.isSafeInteger(processID) || processID <= 0 || !Number.isSafeInteger(parentID)) {
      fail("Windows process inspection returned an invalid process record")
    }
    return { ProcessId: processID, ParentProcessId: parentID }
  })
}

function windowsDescendants(processes, roots) {
  const children = new Map()
  for (const record of processes) {
    if (!children.has(record.ParentProcessId)) children.set(record.ParentProcessId, [])
    children.get(record.ParentProcessId).push(record.ProcessId)
  }
  const descendants = new Set()
  const queued = new Set(roots)
  const queue = [...roots]
  for (let index = 0; index < queue.length; index += 1) {
    for (const child of children.get(queue[index]) || []) {
      if (queued.has(child)) continue
      queued.add(child)
      descendants.add(child)
      queue.push(child)
    }
  }
  return descendants
}

async function terminateWindowsProcessTree(pid, force, control) {
  const runTaskkill = control.taskkill || taskkillTree
  const inspectProcesses = control.inspectProcesses || windowsProcessSnapshot
  const processIsAlive = control.processAlive || processAlive
  const now = control.now || Date.now
  const sleep = control.sleep || delay
  const commandTimeoutMs = boundedCommandTimeout(
    control.commandTimeoutMs ?? WINDOWS_COMMAND_TIMEOUT_MS
  )
  const verificationTimeoutMs = Number(
    control.verificationTimeoutMs ?? WINDOWS_VERIFICATION_TIMEOUT_MS
  )
  const pollIntervalMs = Number(control.pollIntervalMs ?? 50)
  if (!Number.isFinite(verificationTimeoutMs) || verificationTimeoutMs <= 0) {
    fail(`Invalid Windows verification timeout: ${verificationTimeoutMs}`)
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    fail(`Invalid Windows verification poll interval: ${pollIntervalMs}`)
  }

  const knownDescendants = new Set()
  const forcedDescendants = new Set()
  const problems = new Set()
  const recordProblem = (message) => problems.add(message)
  const taskkill = (target, shouldForce, timeoutMs) => {
    const bounded = Math.min(commandTimeoutMs, Math.floor(timeoutMs))
    if (bounded <= 0) {
      recordProblem(`taskkill for process tree ${target} had no bounded time remaining`)
      return
    }
    try {
      const result = runTaskkill(target, shouldForce, boundedCommandTimeout(bounded))
      const problem = processCommandProblem(
        `taskkill for process tree ${target}${shouldForce ? " with /F" : ""}`,
        result
      )
      if (problem) recordProblem(problem)
    } catch (error) {
      recordProblem(
        `taskkill for process tree ${target}${shouldForce ? " with /F" : ""} threw: ${error.message}`
      )
    }
  }
  const inspect = (timeoutMs) => {
    const bounded = Math.min(commandTimeoutMs, Math.floor(timeoutMs))
    if (bounded <= 0) {
      recordProblem("Windows process inspection had no bounded time remaining")
      return null
    }
    try {
      const records = inspectProcesses(boundedCommandTimeout(bounded))
      if (!Array.isArray(records)) fail("inspection did not return an array")
      return records.map((record) => {
        const processID = Number(record?.ProcessId)
        const parentID = Number(record?.ParentProcessId)
        if (!Number.isSafeInteger(processID) || processID <= 0 || !Number.isSafeInteger(parentID)) {
          fail("inspection returned an invalid process record")
        }
        return { ProcessId: processID, ParentProcessId: parentID }
      })
    } catch (error) {
      recordProblem(`Windows process inspection failed: ${error.message}`)
      return null
    }
  }
  const discover = (processes) => {
    if (!processes) return null
    const descendants = windowsDescendants(processes, [pid, ...knownDescendants])
    for (const descendant of descendants) knownDescendants.add(descendant)
    return descendants
  }
  const alive = (target) => {
    try {
      return Boolean(processIsAlive(target))
    } catch (error) {
      recordProblem(`Windows liveness check for process ${target} failed: ${error.message}`)
      return true
    }
  }

  discover(inspect(commandTimeoutMs))
  taskkill(pid, force, commandTimeoutMs)
  // Escalation is unconditional: a graceful failure, exception, or absent leader
  // must never prevent this forced tree attempt.
  taskkill(pid, true, commandTimeoutMs)

  const deadline = now() + verificationTimeoutMs
  let cleanSnapshots = 0
  let survivors = [pid, ...knownDescendants]
  for (let cycle = 0; cycle < WINDOWS_VERIFICATION_CYCLES; cycle += 1) {
    const beforeRemaining = deadline - now()
    if (beforeRemaining <= 0) break
    discover(inspect(beforeRemaining))

    for (const descendant of knownDescendants) {
      const remaining = deadline - now()
      if (remaining <= 0) break
      if (!forcedDescendants.has(descendant) || alive(descendant)) {
        taskkill(descendant, true, remaining)
        forcedDescendants.add(descendant)
      }
    }

    const verificationRemaining = deadline - now()
    if (verificationRemaining <= 0) break
    const processes = inspect(verificationRemaining)
    discover(processes)
    const present = processes ? new Set(processes.map((record) => record.ProcessId)) : null
    survivors = [pid, ...knownDescendants].filter(
      (target) => !present || present.has(target) || alive(target)
    )
    if (present && survivors.length === 0) cleanSnapshots += 1
    else cleanSnapshots = 0
    if (cleanSnapshots >= 2) return

    const sleepRemaining = deadline - now()
    if (sleepRemaining <= 0) break
    await sleep(Math.min(pollIntervalMs, sleepRemaining))
  }

  const diagnostics = [...problems].join("; ")
  fail(
    `Windows process tree ${pid} could not be verified terminated; ` +
      `surviving or unverified PIDs: ${[...new Set(survivors)].join(", ") || "unknown"}` +
      `${diagnostics ? `; ${diagnostics}` : ""}`
  )
}

async function terminateProcess(child, { force = false } = {}, control = {}) {
  if (!child?.pid) return
  const pid = child.pid
  if ((control.platform || process.platform) === "win32") {
    await terminateWindowsProcessTree(pid, force, control)
    return
  }

  const signal = force ? "SIGKILL" : "SIGTERM"
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code === "ESRCH") return
    throw error
  }
  const graceMs = force ? 2_000 : 750
  if (await waitForProcessGroupExit(pid, graceMs)) return
  if (!force) {
    await terminateProcess(child, { force: true }, control)
    return
  }
  fail(`POSIX process group ${pid} survived SIGKILL`)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason || new Error("Operation aborted")
}

async function startHost(
  binary,
  root,
  environment,
  { timeoutMs = STARTUP_TIMEOUT_MS, signal } = {}
) {
  const port = await reservePort()
  const logPath = path.join(root, "evidence", "host.log")
  const child = spawn(
    binary,
    [
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
      "--log-level",
      "debug",
      "--print-logs",
    ],
    {
      cwd: path.join(root, "project"),
      env: environment,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }
  )
  child.stdout.on("data", boundedAppender(logPath))
  child.stderr.on("data", boundedAppender(logPath))
  const baseUrl = `http://127.0.0.1:${port}`
  const headers = {
    authorization: `Basic ${Buffer.from("opencode:offline-server-password").toString("base64")}`,
  }
  const deadline = Date.now() + timeoutMs
  let lastError = "not ready"
  try {
    while (Date.now() < deadline) {
      throwIfAborted(signal)
      if (child.exitCode !== null || child.signalCode !== null) {
        fail(`OpenCode exited during startup; see ${logPath}`)
      }
      try {
        const response = await fetch(`${baseUrl}/api/info`, {
          headers,
          signal: signal
            ? AbortSignal.any([AbortSignal.timeout(1_000), signal])
            : AbortSignal.timeout(1_000),
        })
        if (response.ok) {
          const info = await response.json()
          return { child, baseUrl, headers, logPath, info }
        }
        lastError = `HTTP ${response.status}`
      } catch (error) {
        throwIfAborted(signal)
        lastError = error.message
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    fail(`OpenCode startup readiness timed out: ${lastError}; see ${logPath}`)
  } catch (error) {
    await terminateProcess(child, { force: true })
    throw error
  }
}

function apiUrl(host, root, route) {
  const url = new URL(route, host.baseUrl)
  url.searchParams.set("directory", path.join(root, "project"))
  return url
}

async function api(host, root, route, { method = "GET", body, signal } = {}) {
  const response = await fetch(apiUrl(host, root, route), {
    method,
    headers: {
      ...host.headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal
      ? AbortSignal.any([AbortSignal.timeout(10_000), signal])
      : AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  if (!response.ok) fail(`${method} ${route} -> ${response.status}: ${text}`)
  return text ? JSON.parse(text) : null
}

function readJsonLines(filePath, { allowMissing = false } = {}) {
  let text
  try {
    text = readFileSync(filePath, "utf8")
  } catch (error) {
    if (allowMissing && error.code === "ENOENT") return []
    throw error
  }
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line)
      } catch (error) {
        throw new Error(`Malformed JSONL evidence at ${filePath}:${index + 1}: ${error.message}`, {
          cause: error,
        })
      }
    })
}

async function waitFor(predicate, description, timeoutMs = SCENARIO_TIMEOUT_MS, signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted)
      throw signal.reason || new Error(`Aborted while waiting for ${description}`)
    const result = await predicate()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  fail(`Timed out waiting for ${description}`)
}

async function smoke(binary, root) {
  const model = await startFakeModel({ evidenceDirectory: path.join(root, "evidence") })
  let host
  const eventController = new AbortController()
  const events = []
  try {
    const environment = isolatedEnvironment(root, model.url)
    const configPath = writeConfiguration(environment, model.url)
    host = await startHost(binary, root, environment)
    const eventResponse = await fetch(apiUrl(host, root, "/api/event"), {
      headers: host.headers,
      signal: AbortSignal.any([eventController.signal, AbortSignal.timeout(STARTUP_TIMEOUT_MS)]),
    })
    if (!eventResponse.ok) fail(`Event stream returned HTTP ${eventResponse.status}`)
    void (async () => {
      const reader = eventResponse.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const frames = buffer.split("\n\n")
          buffer = frames.pop()
          for (const frame of frames) {
            const data = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("\n")
            if (data) events.push(JSON.parse(data))
          }
        }
      } catch (error) {
        if (!eventController.signal.aborted) events.push({ eventStreamError: error.message })
      }
    })()

    const session = await api(host, root, "/api/session", { method: "POST", body: {} })
    const sessionID = session.id || session.sessionID || session.data?.id
    if (!sessionID) fail(`Session create returned no ID: ${JSON.stringify(session)}`)
    await api(host, root, `/api/session/${sessionID}/prompt`, {
      method: "POST",
      body: { text: "SMOKE_FINAL" },
    })
    await waitFor(() => model.requests.length >= 1, "final-text model request")
    await waitFor(
      () => events.some((event) => JSON.stringify(event).includes("fixture final text")),
      "final-text SSE"
    )

    if (process.argv.includes("--routes")) {
      const results = []
      const attempt = async (name, route, method, body) => {
        try {
          const result = await api(host, root, route, { method, body })
          results.push({ name, result })
          return result
        } catch (error) {
          results.push({ name, error: error.message })
          return undefined
        }
      }
      const messages = await attempt(
        "messages",
        `/api/session/${sessionID}/message`,
        "GET",
        undefined
      )
      const userID = messages?.data?.find((message) => message.type === "user")?.id
      await attempt("generate", `/api/session/${sessionID}/generate`, "POST", {
        prompt: "GENERATE_PROBE",
      })
      await waitFor(
        () =>
          readJsonLines(environment.OMAGENTS_V2_FIXTURE_EVIDENCE, {
            allowMissing: true,
          }).some((entry) => entry.type === "hook" && entry.hook === "generate"),
        "generate hook"
      )
      await attempt("compact", `/api/session/${sessionID}/compact`, "POST", {})
      await waitFor(
        () => events.some((event) => event.type === "session.compaction.ended"),
        "successful compaction"
      )
      await attempt("revert-stage", `/api/session/${sessionID}/revert/stage`, "POST", {
        messageID: userID,
      })
      await attempt("revert-clear", `/api/session/${sessionID}/revert`, "DELETE", undefined)
      await attempt("revert-stage-2", `/api/session/${sessionID}/revert/stage`, "POST", {
        messageID: userID,
      })
      await attempt("revert-commit", `/api/session/${sessionID}/revert/commit`, "POST", {})
      await attempt("fork", `/api/session/${sessionID}/fork`, "POST", {})
      await new Promise((resolve) => setTimeout(resolve, 500))
      console.log(
        JSON.stringify(
          {
            routes: results,
            fixture: readJsonLines(environment.OMAGENTS_V2_FIXTURE_EVIDENCE).filter(
              (entry) =>
                entry.type === "hook" ||
                [
                  "session.compaction.ended",
                  "session.revert.staged",
                  "session.revert.cleared",
                  "session.revert.committed",
                  "session.forked",
                ].includes(entry.event?.type)
            ),
            requests: model.requests.map((request) => ({
              sequence: request.sequence,
              headers: request.headers,
              lastUser: request.body.messages?.at(-1),
              system: request.body.system?.map((part) => part.text?.slice(0, 100)),
            })),
            events: events.filter((event) =>
              [
                "session.compaction.ended",
                "session.revert.staged",
                "session.revert.cleared",
                "session.revert.committed",
                "session.forked",
              ].includes(event.type)
            ),
          },
          null,
          2
        )
      )
      return
    }

    await api(host, root, `/api/session/${sessionID}/prompt`, {
      method: "POST",
      body: { text: "LAUNCH:smoke" },
    })
    await waitFor(
      () => model.requests.some((request) => JSON.stringify(request.body).includes("tool_result")),
      "native subagent continuation"
    )
    await waitFor(
      () =>
        readJsonLines(environment.OMAGENTS_V2_FIXTURE_EVIDENCE, { allowMissing: true }).length > 0,
      "ordered fixture evidence"
    )

    const summary = {
      host: host.info,
      configPath,
      sessionID,
      modelRequestCount: model.requests.length,
      nativeToolUses: model.requests.filter((request) =>
        JSON.stringify(request.body).includes('"name":"subagent"')
      ).length,
      continuations: model.requests.filter((request) =>
        JSON.stringify(request.body).includes("tool_result")
      ).length,
      eventTypes: events.map((event) => event.type || event.event?.type).filter(Boolean),
      lifecycleEvents: events.filter((event) =>
        ["session.execution.succeeded", "experimental.job.updated"].includes(event.type)
      ),
      board: JSON.parse(
        readFileSync(
          path.join(environment.XDG_DATA_HOME, "opencode", "storage", "omagents", "job-board.json"),
          "utf8"
        )
      ),
      fixture: readJsonLines(environment.OMAGENTS_V2_FIXTURE_EVIDENCE).map((entry) => ({
        sequence: entry.sequence,
        type: entry.type,
        hook: entry.hook,
        requestKind: entry.requestKind,
        boardParts: entry.boardParts?.length,
        eventType: entry.event?.type,
      })),
      requests: model.requests.map((request) => ({
        sequence: request.sequence,
        sessionID: request.headers["x-opencode-session-id"],
        model: request.body.model,
        system: (request.body.system || []).map((part) => part.text?.slice(0, 100)),
        messages: request.body.messages,
        tools: (request.body.tools || []).map((tool) => tool.name),
      })),
    }
    console.log(JSON.stringify({ smoke: "PASS", ...summary }, null, 2))
  } finally {
    eventController.abort()
    if (host) await terminateProcess(host.child)
    await model.close()
  }
}

function boardFile(world) {
  return path.join(
    world.environment.XDG_DATA_HOME,
    "opencode",
    "storage",
    "omagents",
    "job-board.json"
  )
}

function readBoard(world) {
  return JSON.parse(readFileSync(boardFile(world), "utf8"))
}

function boardJob(world, token, parentSessionId) {
  let board
  try {
    board = readBoard(world)
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
  return board.jobs.find(
    (job) =>
      job.description === `objective:${token}` &&
      (!parentSessionId || job.parentSessionId === parentSessionId)
  )
}

function requestText(request) {
  return JSON.stringify(request.body)
}

function boardRequests(world, parentSessionId, token) {
  return world.model.requests.filter(
    (request) =>
      request.headers["x-opencode-session-id"] === parentSessionId &&
      requestText(request).includes("SENTINEL: omagents-job-board-v1") &&
      requestText(request).includes("#### Pending outcomes") &&
      requestText(request).includes(`objective:${token}`)
  )
}

function fixtureEntries(world, type, sessionID) {
  return readJsonLines(world.environment.OMAGENTS_V2_FIXTURE_EVIDENCE, {
    allowMissing: true,
  }).filter((entry) => entry.type === type && (!sessionID || entry.sessionID === sessionID))
}

function fixtureHooks(world, hook, sessionID) {
  return fixtureEntries(world, "hook", sessionID).filter((entry) => entry.hook === hook)
}

function validateFixtureEvidence(world) {
  const filePath = world.environment.OMAGENTS_V2_FIXTURE_EVIDENCE
  let entries
  try {
    entries = readJsonLines(filePath)
  } catch (error) {
    throw new Error(`Required final fixture evidence is unreadable: ${error.message}`, {
      cause: error,
    })
  }
  assert.ok(entries.length > 0, "Required final fixture evidence must not be empty")
  const failures = entries.filter(
    (entry) => entry.type === "hook.registration.failed" || entry.type === "event.error"
  )
  assert.equal(
    failures.length,
    0,
    `Fixture evidence contains failures: ${failures
      .map((entry) => `${entry.processID}:${entry.type}:${entry.hook || entry.error}`)
      .join(", ")}`
  )

  const requiredHooks = ["context", "experimental.idle", "compaction", "generate", "title", "fork"]
  let eventRecords = 0
  for (let process = 1; process <= world.process; process += 1) {
    const processID = `host-${process}`
    const processEntries = entries.filter((entry) => entry.processID === processID)
    assert.ok(
      processEntries.some((entry) => entry.type === "fixture.setup"),
      `${processID} fixture setup evidence is missing`
    )
    for (const hook of requiredHooks) {
      assert.ok(
        processEntries.some((entry) => entry.type === "hook.registered" && entry.hook === hook),
        `${processID} did not register required ${hook} hook`
      )
    }
    const processEvents = processEntries.filter((entry) => entry.type === "event").length
    assert.ok(processEvents > 0, `${processID} fixture event evidence must not be empty`)
    eventRecords += processEvents
  }
  return { processes: world.process, hooksPerProcess: requiredHooks.length, eventRecords }
}

function hostEvents(world, type, sessionID) {
  return world.events.filter(
    (event) =>
      event.type === type &&
      (!sessionID || event.data?.sessionID === sessionID || event.sessionID === sessionID)
  )
}

function assertLegacyOnly(world) {
  const board = readBoard(world)
  assert.deepEqual(board.deliveries, [], "candidate deliveries must not participate")
  assert.deepEqual(board.checkpoints, [], "candidate checkpoints must not participate")
  assert.ok(board.parents.every((parent) => parent.mode === "legacy"))
}

function sessionIDFrom(response) {
  return response?.id || response?.sessionID || response?.data?.id || response?.data?.sessionID
}

class ScenarioWorld {
  constructor(binary, root, model, environment, controller = new AbortController()) {
    this.binary = binary
    this.root = root
    this.model = model
    this.environment = environment
    this.events = []
    this.host = undefined
    this.eventController = undefined
    this.process = 0
    this.controller = controller
    this.closePromise = undefined
  }

  static async create(
    binary,
    root,
    { plan = {}, mutation = "", fixtureFailure = "", controller = new AbortController() } = {}
  ) {
    mkdirSync(root, { recursive: true })
    const model = await startFakeModel({ evidenceDirectory: path.join(root, "evidence"), plan })
    try {
      throwIfAborted(controller.signal)
      const environment = isolatedEnvironment(root, model.url)
      environment.OMAGENTS_V2_FIXTURE_MUTATION = mutation
      environment.OMAGENTS_V2_FIXTURE_TEST_FAILURE = fixtureFailure
      if (fixtureFailure === "stall-info") environment.OMAGENTS_V2_FAKE_STALL_INFO = "1"
      writeConfiguration(environment, model.url)
      return new ScenarioWorld(binary, root, model, environment, controller)
    } catch (error) {
      await model.close()
      throw error
    }
  }

  get signal() {
    return this.controller.signal
  }

  async start({ timeoutMs = STARTUP_TIMEOUT_MS } = {}) {
    assert.equal(this.host, undefined, "host is already running")
    this.process += 1
    this.environment.OMAGENTS_V2_FIXTURE_PROCESS_ID = `host-${this.process}`
    const startupController = new AbortController()
    const startupTimeout = setTimeout(() => {
      startupController.abort(new Error(`OpenCode startup deadline expired after ${timeoutMs}ms`))
    }, timeoutMs)
    const signal = AbortSignal.any([this.signal, startupController.signal])
    try {
      this.host = await startHost(this.binary, this.root, this.environment, {
        timeoutMs,
        signal,
      })
      this.eventController = new AbortController()
      const response = await fetch(apiUrl(this.host, this.root, "/api/event"), {
        headers: this.host.headers,
        signal: AbortSignal.any([this.eventController.signal, signal]),
      })
      if (!response.ok) fail(`Event stream returned HTTP ${response.status}`)
      void this.consumeEvents(response)
      return this
    } catch (error) {
      await this.stop({ hard: true })
      throw error
    } finally {
      clearTimeout(startupTimeout)
    }
  }

  async consumeEvents(response) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop()
        for (const frame of frames) {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n")
          if (data) this.events.push(JSON.parse(data))
        }
      }
    } catch (error) {
      if (!this.eventController?.signal.aborted && !this.signal.aborted) {
        this.events.push({ type: "fixture.eventStreamError", error: error.message })
      }
    }
  }

  async stop({ hard = false } = {}) {
    this.eventController?.abort()
    this.eventController = undefined
    if (this.host) await terminateProcess(this.host.child, { force: hard })
    this.host = undefined
  }

  close() {
    this.closePromise ??= (async () => {
      if (!this.controller.signal.aborted) this.controller.abort(new Error("scenario cleanup"))
      await this.stop({ hard: true })
      await this.model.close()
    })()
    return this.closePromise
  }

  async wait(predicate, description, timeoutMs) {
    return waitFor(predicate, description, timeoutMs, this.signal)
  }

  async api(route, options = {}) {
    assert.ok(this.host, "host must be running")
    return api(this.host, this.root, route, { ...options, signal: this.signal })
  }

  async createSession() {
    const response = await this.api("/api/session", { method: "POST", body: {} })
    const sessionID = sessionIDFrom(response)
    assert.ok(sessionID, `session create returned no ID: ${JSON.stringify(response)}`)
    return sessionID
  }

  async prompt(sessionID, text) {
    return this.api(`/api/session/${sessionID}/prompt`, {
      method: "POST",
      body: { text },
    })
  }

  async messages(sessionID) {
    const response = await this.api(`/api/session/${sessionID}/message`)
    return response?.data || response || []
  }

  async launch(token, parentSessionId) {
    const parent = parentSessionId || (await this.createSession())
    await this.prompt(parent, `LAUNCH:${token}`)
    await this.wait(() => boardJob(this, token, parent), `${token} native child Board registration`)
    return { parent, job: boardJob(this, token, parent) }
  }

  async waitExecution(type, sessionID, after = 0) {
    await this.wait(
      () => hostEvents(this, type, sessionID).length > after,
      `${type} for ${sessionID}`
    )
  }
}

async function waitForOutcome(world, token, parent, state = "completed") {
  await world.wait(() => {
    const job = boardJob(world, token, parent)
    return job?.executionState === state
  }, `${token} ${state} execution`)
  return boardJob(world, token, parent)
}

async function waitForNotification(world, token, parent, state) {
  await world.wait(
    () => boardJob(world, token, parent)?.notificationState === state,
    `${token} ${state} notification`
  )
  return boardJob(world, token, parent)
}

async function scenarioPrimaryMultiStep(world) {
  const { parent } = await world.launch("primary")
  await waitForOutcome(world, "primary", parent)
  await world.wait(
    () => boardRequests(world, parent, "primary").length >= 1,
    "first completed-outcome Board request"
  )
  const idleBaseline = fixtureHooks(world, "experimental.idle", parent).length
  await world.wait(
    () => boardRequests(world, parent, "primary").length >= 2,
    "two completed-outcome Board requests"
  )

  const requests = boardRequests(world, parent, "primary")
  assert.ok(
    requests[0].body.messages.some((message) =>
      requestText({ body: message }).includes("tool_result")
    )
  )
  assert.ok(requestText(requests[1]).includes("parallel_status"))
  assert.equal(boardJob(world, "primary", parent).notificationState, "injected")
  assert.equal(
    fixtureHooks(world, "experimental.idle", parent).length,
    idleBaseline,
    "no new idle may occur while the final response is held"
  )
  assertLegacyOnly(world)
  assert.equal(
    hostEvents(world, "session.idle", parent).length,
    0,
    "deprecated idle must not participate"
  )

  const contexts = fixtureHooks(world, "context", parent).filter((entry) =>
    entry.boardParts?.some(
      (part) =>
        part.text?.includes("#### Pending outcomes") && part.text?.includes("objective:primary")
    )
  )
  assert.ok(contexts.length >= 2)
  assert.ok(contexts.every((entry) => entry.parallelPromptPresent))
  const childID = boardJob(world, "primary", parent).hostTaskId
  assert.ok(requests.every((request) => requestText(request).includes(childID)))

  world.model.release("primary-final")
  await world.waitExecution("session.execution.succeeded", parent)
  await world.wait(
    () => fixtureHooks(world, "experimental.idle", parent).length > 0,
    "parent experimental.idle hook"
  )
  await waitForNotification(world, "primary", parent, "acknowledged")
  const idle = fixtureHooks(world, "experimental.idle", parent).at(-1)
  assert.ok(
    contexts.at(-1).sequence < idle.sequence,
    "presentation must precede idle acknowledgement"
  )
  assert.equal(hostEvents(world, "session.idle", parent).length, 0)
  assertLegacyOnly(world)
  return {
    parentSessionId: parent,
    childSessionId: childID,
    boardRequestSequences: requests.map((request) => request.sequence),
    preIdleNotification: "injected",
    postIdleNotification: "acknowledged",
    idleHookSequence: idle.sequence,
    deprecatedIdleEvents: 0,
    candidateProofRecords: 0,
  }
}

async function scenarioPrimaryOnly(world) {
  const { parent } = await world.launch("compose")
  await waitForOutcome(world, "compose", parent)
  await waitForNotification(world, "compose", parent, "acknowledged")
  await world.wait(() => fixtureHooks(world, "title", parent).length > 0, "real title hook")
  const boardBefore = readBoard(world)

  await world.api(`/api/session/${parent}/generate`, {
    method: "POST",
    body: { prompt: "GENERATE_PRIMARY_ONLY" },
  })
  await world.wait(() => fixtureHooks(world, "generate", parent).length > 0, "generate hook")
  await world.api(`/api/session/${parent}/compact`, { method: "POST", body: {} })
  await world.wait(
    () => hostEvents(world, "session.compaction.ended", parent).length > 0,
    "compaction ended"
  )
  await world.wait(() => fixtureHooks(world, "compaction", parent).length > 0, "compaction hook")

  const contexts = fixtureHooks(world, "context", parent)
  assert.ok(contexts.length > 0)
  assert.ok(contexts.every((entry) => !entry.requestKind || entry.requestKind === "primary"))
  for (const hook of ["compaction", "generate", "title"]) {
    const entries = fixtureHooks(world, hook, parent)
    assert.ok(entries.length > 0, `${hook} hook was not observed`)
    assert.ok(entries.every((entry) => (entry.boardParts || []).length === 0))
  }
  const nonPrimaryRequests = world.model.requests.filter(
    (request) =>
      requestText(request).includes("GENERATE_PRIMARY_ONLY") ||
      requestText(request).includes("You MUST summarize the conversation above") ||
      requestText(request).includes("You name conversations")
  )
  assert.ok(nonPrimaryRequests.length >= 3)
  assert.ok(
    nonPrimaryRequests.every(
      (request) => !requestText(request).includes("SENTINEL: omagents-job-board-v1")
    )
  )
  assert.deepEqual(
    readBoard(world),
    boardBefore,
    "non-primary work must leave Board state untouched"
  )
  return {
    parentSessionId: parent,
    contextRequestKinds: [...new Set(contexts.map((entry) => entry.requestKind || "primary"))],
    separateHooks: ["compaction", "generate", "title"],
    nonPrimaryModelRequests: nonPrimaryRequests.map((request) => request.sequence),
    boardChanged: false,
  }
}

async function interruptParent(world, parent) {
  await world.api(`/api/session/${parent}/interrupt`, { method: "POST", body: {} })
  await world.waitExecution("session.execution.interrupted", parent)
}

async function scenarioExecutionOutcomes(world, plan) {
  const { parent } = await world.launch("httpfail")
  await waitForOutcome(world, "httpfail", parent)
  const failureIdleBaseline = fixtureHooks(world, "experimental.idle", parent).length
  await world.wait(
    () => boardRequests(world, parent, "httpfail").length > 0,
    "failure Board request"
  )
  await world.waitExecution("session.execution.failed", parent)
  const failedChild = boardJob(world, "httpfail", parent)
  assert.equal(failedChild.executionState, "completed")
  assert.equal(failedChild.notificationState, "injected")
  assert.equal(
    fixtureHooks(world, "experimental.idle", parent).length,
    failureIdleBaseline,
    "failed execution must not add an acknowledgement-capable idle"
  )

  plan.boardActions.httpfail[0] = { type: "final", text: "failure redelivery received" }
  await world.prompt(parent, "RECOVER_HTTP_FAILURE")
  await world.wait(() => boardRequests(world, parent, "httpfail").length >= 2, "failure redelivery")
  await waitForNotification(world, "httpfail", parent, "acknowledged")
  assert.equal(boardJob(world, "httpfail", parent).executionState, "completed")
  const idleAfterFailure = fixtureHooks(world, "experimental.idle", parent).length

  await world.prompt(parent, "LAUNCH:interrupted")
  await waitForOutcome(world, "interrupted", parent)
  const interruptionIdleBaseline = fixtureHooks(world, "experimental.idle", parent).length
  await world.wait(
    () => boardRequests(world, parent, "interrupted").length > 0,
    "interruption Board request"
  )
  await interruptParent(world, parent)
  const interruptedChild = boardJob(world, "interrupted", parent)
  assert.equal(interruptedChild.executionState, "completed")
  assert.equal(interruptedChild.notificationState, "injected")
  assert.equal(
    fixtureHooks(world, "experimental.idle", parent).length,
    interruptionIdleBaseline,
    "interruption must not add an acknowledgement-capable idle"
  )

  const succeededBeforeControl = hostEvents(world, "session.execution.succeeded", parent).length
  const compactionBeforeControl = hostEvents(world, "session.compaction.ended", parent).length
  const compactionHooksBeforeControl = fixtureHooks(world, "compaction", parent).length
  await world.api(`/api/session/${parent}/compact`, { method: "POST", body: {} })
  await world.wait(
    () => hostEvents(world, "session.execution.succeeded", parent).length > succeededBeforeControl,
    "control-only compaction execution success"
  )
  await world.wait(
    () => hostEvents(world, "session.compaction.ended", parent).length > compactionBeforeControl,
    "control-only compaction completion"
  )
  await world.wait(
    () => fixtureHooks(world, "compaction", parent).length > compactionHooksBeforeControl,
    "control-only compaction hook"
  )
  assert.equal(boardJob(world, "interrupted", parent).notificationState, "injected")
  assert.equal(fixtureHooks(world, "experimental.idle", parent).length, interruptionIdleBaseline)

  plan.boardActions.interrupted[0] = { type: "final", text: "interruption redelivery received" }
  await world.prompt(parent, "RECOVER_INTERRUPTION")
  await world.wait(
    () => boardRequests(world, parent, "interrupted").length >= 2,
    "interruption redelivery"
  )
  await waitForNotification(world, "interrupted", parent, "acknowledged")
  assert.equal(boardJob(world, "interrupted", parent).executionState, "completed")
  assert.ok(fixtureHooks(world, "experimental.idle", parent).length > interruptionIdleBaseline)
  return {
    parentSessionId: parent,
    failure: { execution: "failed", childExecution: "completed", redelivered: true },
    interruption: { execution: "interrupted", childExecution: "completed", redelivered: true },
    controlOnlySuccess: { acknowledged: false, idleHooksAdded: 0 },
  }
}

const VALID_COMPACTION = [
  "## Objective",
  "- Verify offline compaction",
  "## Requirements",
  "- Preserve execution state",
  "## Decisions",
  "- Use real host events",
  "## Work State",
  "### Completed",
  "- Child completed",
  "### Active",
  "- Recover pending outcome",
  "### Blocked",
  "- (none)",
  "## Next Move",
  "1. Redeliver on a primary request",
  "## Relevant Files",
  "- (none)",
  "## Important Context",
  "- Board state is authoritative",
].join("\n")

async function scenarioCompactionRevert(world) {
  const { parent } = await world.launch("compact")
  await waitForOutcome(world, "compact", parent)
  await world.waitExecution("session.execution.failed", parent)
  const original = boardJob(world, "compact", parent)
  assert.equal(original.notificationState, "injected")

  await world.api(`/api/session/${parent}/compact`, { method: "POST", body: {} })
  await world.wait(
    () => hostEvents(world, "session.compaction.ended", parent).length > 0,
    "successful compaction"
  )
  assert.equal(boardJob(world, "compact", parent).notificationState, "injected")
  await world.api(`/api/session/${parent}/compact`, { method: "POST", body: {} })
  await world.wait(
    () => hostEvents(world, "session.compaction.failed", parent).length > 0,
    "failed compaction"
  )
  assert.equal(boardJob(world, "compact", parent).notificationState, "injected")

  const messages = await world.messages(parent)
  const userID = messages.find((message) => message.type === "user")?.id
  assert.ok(userID, "real user message ID is required for revert")
  await world.api(`/api/session/${parent}/revert/stage`, {
    method: "POST",
    body: { messageID: userID },
  })
  await world.wait(
    () => hostEvents(world, "session.revert.staged", parent).length > 0,
    "staged revert"
  )
  await world.api(`/api/session/${parent}/revert`, { method: "DELETE" })
  await world.wait(
    () => hostEvents(world, "session.revert.cleared", parent).length > 0,
    "cleared revert"
  )
  await world.api(`/api/session/${parent}/revert/stage`, {
    method: "POST",
    body: { messageID: userID },
  })
  await world.wait(
    () => hostEvents(world, "session.revert.staged", parent).length >= 2,
    "second staged revert"
  )
  await world.api(`/api/session/${parent}/revert/commit`, { method: "POST", body: {} })
  await world.wait(
    () => hostEvents(world, "session.revert.committed", parent).length > 0,
    "committed revert"
  )

  const after = boardJob(world, "compact", parent)
  assert.equal(after.executionState, original.executionState)
  assert.equal(after.terminalAt, original.terminalAt)
  assert.equal(after.notificationState, "injected")
  assert.ok(after.revision >= original.revision)
  world.model.requestPlan.boardActions.compact[0] = {
    type: "final",
    text: "post-revert redelivery",
  }
  await world.prompt(parent, "RECOVER_AFTER_REVERT")
  await world.wait(
    () => boardRequests(world, parent, "compact").length >= 2,
    "post-compaction/revert Board redelivery"
  )
  await waitForNotification(world, "compact", parent, "acknowledged")

  const lifecycleTypes = world.events
    .map((event) => event.type)
    .filter((type) => type?.startsWith("session.compaction.") || type?.startsWith("session.revert"))
  const allowed = new Set([
    "session.compaction.started",
    "session.compaction.delta",
    "session.compaction.ended",
    "session.compaction.failed",
    "session.revert.staged",
    "session.revert.cleared",
    "session.revert.committed",
  ])
  assert.ok(
    lifecycleTypes.every((type) => allowed.has(type)),
    `unexpected lifecycle events: ${lifecycleTypes}`
  )
  for (const required of [
    "session.compaction.ended",
    "session.compaction.failed",
    "session.revert.staged",
    "session.revert.cleared",
    "session.revert.committed",
  ]) {
    assert.ok(lifecycleTypes.includes(required), `${required} was not observed`)
  }
  return {
    parentSessionId: parent,
    lifecycleEvents: lifecycleTypes.filter((type) => !type.endsWith(".delta")),
    executionFactsPreserved: true,
    unacknowledgedThroughLifecycle: true,
    redeliveredAfterCommit: true,
  }
}

async function scenarioRestartInjected(world, plan) {
  const { parent } = await world.launch("restart")
  await waitForOutcome(world, "restart", parent)
  const launchIdleBaseline = fixtureHooks(world, "experimental.idle", parent).length
  await world.wait(
    () => boardRequests(world, parent, "restart").length > 0,
    "complete Board before hard stop"
  )
  assert.equal(boardJob(world, "restart", parent).notificationState, "injected")
  assert.equal(
    fixtureHooks(world, "experimental.idle", parent).length,
    launchIdleBaseline,
    "the held outcome response must not reach a new idle"
  )
  const child = boardJob(world, "restart", parent)

  await world.stop({ hard: true })
  plan.boardActions.restart[0] = { type: "final", text: "restart redelivery received" }
  assert.equal(boardJob(world, "restart", parent).notificationState, "injected")
  await world.start()
  await world.prompt(parent, "PRIMARY_AFTER_HARD_RESTART")
  await world.wait(
    () => boardRequests(world, parent, "restart").length >= 2,
    "Board in next primary after restart"
  )
  const replay = boardRequests(world, parent, "restart").at(-1)
  assert.ok(
    requestText(replay).includes(child.id) || requestText(replay).includes(child.hostTaskId)
  )
  await waitForNotification(world, "restart", parent, "acknowledged")
  return {
    parentSessionId: parent,
    childSessionId: child.hostTaskId,
    persistedBeforeKill: "injected",
    replayedByNextPrimary: true,
    replayRequestSequence: replay.sequence,
    hostStarts: world.process,
  }
}

async function scenarioLaterHookMutation(world) {
  const { parent } = await world.launch("mutated")
  await waitForOutcome(world, "mutated", parent)
  const launchIdleBaseline = fixtureHooks(world, "experimental.idle", parent).length
  const isOutcomeMutation = (entry) =>
    entry.before?.some(
      (part) =>
        part.owned &&
        part.text.includes("#### Pending outcomes") &&
        part.text.includes("objective:mutated")
    )
  await world.wait(
    () => fixtureEntries(world, "mutation", parent).some(isOutcomeMutation),
    "later-hook completed-outcome Board mutation"
  )
  await world.wait(
    () =>
      world.model.requests.some(
        (request) =>
          request.headers["x-opencode-session-id"] === parent &&
          requestText(request).includes("tool_result") &&
          requestText(request).includes("#### Pending outcomes")
      ),
    "post-mutation outcome provider request"
  )
  const mutation = fixtureEntries(world, "mutation", parent).find(isOutcomeMutation)
  assert.equal(mutation.mode, "remove-outcome-details")
  assert.equal(mutation.draftObservation, "after-production-before-fixture-mutation")
  assert.ok(mutation.before.some((part) => part.owned && /Objective:|Result:/.test(part.text)))
  assert.ok(mutation.after.every((part) => !/Objective:|Result:/.test(part.text)))
  assert.ok(mutation.mutations > 0)

  const provider = world.model.requests.find(
    (request) =>
      request.headers["x-opencode-session-id"] === parent &&
      requestText(request).includes("tool_result") &&
      requestText(request).includes("SENTINEL: omagents-job-board-v1") &&
      requestText(request).includes("#### Pending outcomes") &&
      requestText(request).includes("objective:mutated")
  )
  assert.ok(provider, "provider-visible mutated Board request is missing")
  assert.ok(!requestText(provider).includes("Objective: objective:mutated"))
  assert.ok(!requestText(provider).includes("Result: child result mutated"))
  assert.notEqual(requestText(provider), JSON.stringify(mutation.before))
  assert.equal(boardJob(world, "mutated", parent).notificationState, "injected")
  assert.equal(
    fixtureHooks(world, "experimental.idle", parent).length,
    launchIdleBaseline,
    "the held mutated response must not reach a new idle"
  )

  world.model.release("mutation-final")
  await world.wait(
    () => fixtureHooks(world, "experimental.idle", parent).length > launchIdleBaseline,
    "idle after mutation"
  )
  await waitForNotification(world, "mutated", parent, "acknowledged")
  return {
    parentSessionId: parent,
    draftObservation: mutation.draftObservation,
    mutation: mutation.mode,
    providerRequestSequence: provider.sequence,
    objectiveAndResultVisibleToProvider: false,
    heuristicIdleAcknowledgement: "accepted best-effort composition behavior",
    exactPostHookDetectionClaimed: false,
  }
}

async function scenarioChildShutdown(world) {
  const { parent } = await world.launch("shutdown")
  await world.wait(
    () =>
      boardJob(world, "shutdown", parent)?.executionState === "running" &&
      world.model.requests.some((request) => requestText(request).includes("CHILD:shutdown")),
    "active stalled child"
  )
  const launched = boardJob(world, "shutdown", parent)
  const childID = launched.hostTaskId
  await world.stop()
  const stopped = boardJob(world, "shutdown", parent)
  assert.equal(stopped.executionState, "running", "shutdown must preserve active execution")
  assert.equal(
    stopped.notificationState,
    undefined,
    "active work has no terminal outcome notification"
  )

  const configPath = path.join(world.environment.XDG_CONFIG_HOME, "opencode", "opencode.json")
  const config = JSON.parse(readFileSync(configPath, "utf8"))
  const plugins = config.plugins

  // Production setup awaits Board reconciliation before the ordered fixture's
  // setup record. First prove that a no-outcome restart leaves active work alone.
  assert.equal(plugins.length, 2, "production must be loaded for the unreadable-outcome restart")
  await world.start()
  const reconciliationSession = await world.createSession()
  await world.prompt(reconciliationSession, "STARTUP_RECONCILIATION_ONLY")
  await world.wait(
    () =>
      fixtureEntries(world, "fixture.setup").some(
        (entry) => entry.processID === `host-${world.process}`
      ),
    "production startup reconciliation before the following fixture setup"
  )
  await world.wait(
    () =>
      fixtureHooks(world, "context", reconciliationSession).some(
        (entry) => entry.parallelPromptPresent
      ),
    "production context hook during the unreadable-outcome restart"
  )
  const unreadableSession = await world.api(`/api/session/${childID}`)
  assert.equal(
    unreadableSession?.data?.outcome,
    undefined,
    "the restarted child must not have a readable outcome yet"
  )
  const stillActive = boardJob(world, "shutdown", parent)
  assert.equal(stillActive.executionState, "running", "inactivity is not success")
  assert.equal(
    stillActive.notificationState,
    undefined,
    "an unreadable active outcome must not create a terminal notification"
  )

  // Only the separate outcome-producing run unloads OmAgents. This preserves a
  // genuine readable host result instead of inventing completion in the fixture.
  await world.stop()
  config.plugins = plugins.slice(1)
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  await world.start()
  world.model.release("shutdown-child")
  await world.prompt(childID, "CHILD:shutdown")
  await world.waitExecution("session.execution.succeeded", childID)
  const messages = await world.messages(childID)
  assert.ok(
    messages.some((message) => JSON.stringify(message).includes("child result shutdown")),
    "readable final child outcome"
  )

  await world.stop()
  config.plugins = plugins
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  await world.start()
  const finalReconciliationSession = await world.createSession()
  await world.prompt(finalReconciliationSession, "FINAL_STARTUP_RECONCILIATION_ONLY")
  const recoveredSession = await world.api(`/api/session/${childID}`)
  await world.wait(
    () =>
      fixtureEntries(world, "fixture.setup").some(
        (entry) => entry.processID === `host-${world.process}`
      ),
    "final production startup reconciliation"
  )
  assert.equal(recoveredSession?.data?.outcome, "succeeded")
  await world.prompt(parent, "PRIMARY_AFTER_CHILD_RECOVERY")
  await waitForOutcome(world, "shutdown", parent, "completed")
  const recovered = boardJob(world, "shutdown", parent)
  assert.ok(recovered.terminalAt >= launched.launchedAt)
  assert.notEqual(recovered.executionState, "interrupted")
  await world.wait(
    () => boardRequests(world, parent, "shutdown").length > 0,
    "recovered child Board delivery"
  )
  await waitForNotification(world, "shutdown", parent, "acknowledged")
  return {
    parentSessionId: parent,
    childSessionId: childID,
    stateAfterShutdown: "running",
    fabricatedSuccessBeforeReadableOutcome: false,
    readableFinalOutcome: "child result shutdown",
    completionHostAdapter: "unloaded only while persisting the genuine child result",
    reconciledAfterRestart: "completed",
    hostStarts: world.process,
  }
}

function copiedBoardPrompt(token) {
  return [
    `LAUNCH:${token}`,
    "",
    "### Background Job Board",
    "SENTINEL: omagents-job-board-v1",
    "Do not poll running jobs. Wait for hook-driven completion notifications.",
    "",
    "#### Pending outcomes",
    "- copied-99 / ses_copied_history / general / completed",
    "  Objective: copied historical outcome",
    "  Result: copied historical result",
    "",
    "Acknowledge completed jobs before your final response.",
    "<!-- omagents-job-board-end -->",
  ].join("\n")
}

async function scenarioForkCopiedHistory(world) {
  const parent = await world.createSession()
  await world.prompt(parent, copiedBoardPrompt("forksource"))
  await waitForOutcome(world, "forksource", parent)
  await world.wait(
    () => boardRequests(world, parent, "forksource").length > 0,
    "source Board presentation"
  )
  const sourceBefore = boardJob(world, "forksource", parent)
  await interruptParent(world, parent)
  world.model.release("fork-source")
  assert.equal(boardJob(world, "forksource", parent).notificationState, "injected")

  const sourceMessages = await world.messages(parent)
  const sourceText = JSON.stringify(sourceMessages)
  assert.ok(
    sourceText.includes("SENTINEL: omagents-job-board-v1"),
    "source must contain persisted Board text"
  )
  assert.ok(
    sourceText.includes("background-result") && sourceText.includes("subagent"),
    "source must contain native notices"
  )
  const forkResponse = await world.api(`/api/session/${parent}/fork`, { method: "POST", body: {} })
  const fork = sessionIDFrom(forkResponse)
  assert.ok(
    fork && fork !== parent,
    `fork returned no distinct session: ${JSON.stringify(forkResponse)}`
  )
  await world.wait(() => fixtureHooks(world, "fork", fork).length > 0, "real fork hook")
  await world.wait(
    () => hostEvents(world, "session.forked", fork).length > 0,
    "session.forked event"
  )
  const forkMessages = await world.messages(fork)
  const forkText = JSON.stringify(forkMessages)
  assert.ok(forkText.includes("SENTINEL: omagents-job-board-v1"), "fork must copy Board text")
  assert.ok(
    forkText.includes("background-result") && forkText.includes("subagent"),
    "fork must copy native notices"
  )

  await world.prompt(fork, "FORK_COPIED_HISTORY_ONLY")
  await world.waitExecution("session.execution.succeeded", fork)
  await world.wait(
    () => fixtureHooks(world, "experimental.idle", fork).length > 0,
    "fork copied-history idle"
  )
  const copiedPrimary = world.model.requests.find(
    (request) =>
      request.headers["x-opencode-session-id"] === fork &&
      requestText(request).includes("FORK_COPIED_HISTORY_ONLY")
  )
  assert.ok(copiedPrimary)
  assert.ok(
    !requestText(copiedPrimary).includes("SENTINEL: omagents-job-board-v1"),
    "copied Board must be suppressed"
  )
  assert.ok(
    !requestText(copiedPrimary).includes("ses_copied_history"),
    "copied identity must not be scanned"
  )
  assert.equal(readBoard(world).jobs.filter((job) => job.parentSessionId === fork).length, 0)
  assert.equal(boardJob(world, "forksource", parent).notificationState, "injected")
  assert.equal(
    boardJob(world, "forksource", parent).revision,
    sourceBefore.revision,
    "copied history must not mutate source"
  )

  await world.prompt(fork, "LAUNCH:forkchild")
  await waitForOutcome(world, "forkchild", fork)
  await world.wait(
    () => boardRequests(world, fork, "forkchild").length > 0,
    "fork-scoped Board delivery"
  )
  await waitForNotification(world, "forkchild", fork, "acknowledged")
  const sourceAfter = boardJob(world, "forksource", parent)
  const forkChild = boardJob(world, "forkchild", fork)
  assert.equal(forkChild.parentSessionId, fork)
  assert.notEqual(forkChild.hostTaskId, sourceAfter.hostTaskId)
  assert.equal(sourceAfter.notificationState, "injected")
  assert.equal(sourceAfter.executionState, "completed")
  assert.equal(sourceAfter.terminalAt, sourceBefore.terminalAt)
  assertLegacyOnly(world)
  return {
    sourceParentSessionId: parent,
    forkSessionId: fork,
    sourceChildSessionId: sourceAfter.hostTaskId,
    forkChildSessionId: forkChild.hostTaskId,
    copiedNativeNotice: true,
    copiedBoardText: true,
    copiedHistoryAcknowledgedSource: false,
    forkOwnershipIndependent: true,
    forkChildNotification: "acknowledged",
    sourceNotification: "injected",
  }
}

function processAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    if (error.code === "EPERM") return true
    throw error
  }
}

function probeExecutable(root, name, source) {
  if (process.platform !== "win32") {
    const filePath = path.join(root, `${name}.mjs`)
    writeFileSync(filePath, `#!${process.execPath}\n${source}`, { mode: 0o755 })
    return filePath
  }
  const scriptPath = path.join(root, `${name}.mjs`)
  const commandPath = path.join(root, `${name}.cmd`)
  writeFileSync(scriptPath, source)
  writeFileSync(commandPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`)
  return commandPath
}

const CLEANUP_PROBE_SOURCE = `
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  windowsHide: true,
})
writeFileSync(process.env.OMAGENTS_V2_CLEANUP_PROBE_PID, String(child.pid))
child.unref()
setTimeout(() => process.exit(0), 20)
`

async function cleanupProbe() {
  const parent = opencodeTemporaryParent()
  mkdirSync(parent, { recursive: true })
  const root = realpathSync(mkdtempSync(path.join(parent, "opencode-v2-cleanup-probe-")))
  const failures = []
  try {
    for (const mode of ["leader-exit", "startup-exit"]) {
      const pidPath = path.join(root, `${mode}.pid`)
      const binary = probeExecutable(root, mode, CLEANUP_PROBE_SOURCE)
      let leader
      let groupID
      try {
        if (mode === "leader-exit") {
          leader = spawn(binary, [], {
            detached: process.platform !== "win32",
            env: { ...process.env, OMAGENTS_V2_CLEANUP_PROBE_PID: pidPath },
            stdio: "ignore",
            windowsHide: true,
          })
          groupID = leader.pid
          if (leader.exitCode === null && leader.signalCode === null) {
            await new Promise((resolve) => leader.once("exit", resolve))
          }
          await terminateProcess(leader)
        } else {
          mkdirSync(path.join(root, "evidence"), { recursive: true })
          mkdirSync(path.join(root, "project"), { recursive: true })
          await assert.rejects(
            startHost(binary, root, {
              PATH: process.env.PATH,
              OMAGENTS_V2_CLEANUP_PROBE_PID: pidPath,
            }),
            /exited during startup/
          )
        }
        const descendantPid = Number(readFileSync(pidPath, "utf8"))
        await new Promise((resolve) => setTimeout(resolve, 100))
        assert.equal(
          processAlive(descendantPid),
          false,
          `${mode} left descendant ${descendantPid} running`
        )
        console.log(`PASS: ${mode} descendant cleanup`)
      } catch (error) {
        failures.push(`${mode}: ${error.message}`)
      } finally {
        try {
          const descendantPid = Number(readFileSync(pidPath, "utf8"))
          if (processAlive(descendantPid)) process.kill(descendantPid, "SIGKILL")
        } catch {
          // Best-effort probe cleanup after the assertion has been recorded.
        }
        if (process.platform !== "win32" && groupID) {
          try {
            process.kill(-groupID, "SIGKILL")
          } catch {
            // Best-effort probe cleanup after the assertion has been recorded.
          }
        }
      }
    }
    assert.deepEqual(failures, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function simulatedWindowsCleanup({
  leaderPid,
  descendantPids = [],
  leaderAlive = true,
  lateDescendant,
  inspectionError,
  onTaskkill,
}) {
  const living = new Set(descendantPids)
  const parents = new Map(descendantPids.map((pid) => [pid, leaderPid]))
  if (leaderAlive) living.add(leaderPid)
  const taskkillCalls = []
  const inspectionTimeouts = []
  let inspectionCount = 0
  let now = 0
  const control = {
    platform: "win32",
    commandTimeoutMs: 40,
    verificationTimeoutMs: 120,
    pollIntervalMs: 10,
    now: () => now,
    sleep: async (timeoutMs) => {
      now += timeoutMs
    },
    processAlive: (pid) => living.has(pid),
    inspectProcesses: (timeoutMs) => {
      inspectionCount += 1
      inspectionTimeouts.push(timeoutMs)
      if (inspectionError) throw new Error(inspectionError)
      if (lateDescendant && inspectionCount === lateDescendant.revealOnInspection) {
        parents.set(lateDescendant.pid, lateDescendant.parentPid)
        living.add(lateDescendant.pid)
      }
      return [...living].map((pid) => ({
        ProcessId: pid,
        ParentProcessId: parents.get(pid) || 0,
      }))
    },
    taskkill: (pid, force, timeoutMs) => {
      const call = { pid, force, timeoutMs }
      taskkillCalls.push(call)
      if (onTaskkill) {
        const result = onTaskkill(call, { living, parents })
        if (result) return result
      }
      if (force) living.delete(pid)
      return { status: 0, signal: null, stdout: "", stderr: "" }
    },
  }
  return { leaderPid, living, taskkillCalls, inspectionTimeouts, control }
}

function assertSimulatedWindowsCommandsBounded(simulation) {
  assert.ok(simulation.taskkillCalls.length > 0, "Windows taskkill was not attempted")
  assert.ok(simulation.inspectionTimeouts.length > 0, "Windows tree inspection was not attempted")
  for (const timeoutMs of [
    ...simulation.taskkillCalls.map((call) => call.timeoutMs),
    ...simulation.inspectionTimeouts,
  ]) {
    assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 40)
  }
}

async function windowsCleanupProbe() {
  const failures = []
  const tests = [
    [
      "nonzero initial taskkill escalates and verifies descendants",
      async () => {
        const leaderPid = 3_900_001
        const descendantPid = 3_900_002
        const simulation = simulatedWindowsCleanup({
          leaderPid,
          descendantPids: [descendantPid],
          onTaskkill: ({ pid, force }, { living }) => {
            if (pid === leaderPid && !force) {
              return {
                status: 1,
                signal: null,
                stdout: "",
                stderr: "simulated graceful taskkill failure",
              }
            }
            if (force) living.delete(pid)
          },
        })
        await terminateProcess({ pid: leaderPid }, {}, simulation.control)
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === leaderPid && call.force))
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === descendantPid && call.force))
        assert.equal(simulation.living.size, 0)
        assertSimulatedWindowsCommandsBounded(simulation)
      },
    ],
    [
      "initial taskkill exception escalates and fails closed on survivors",
      async () => {
        const leaderPid = 3_900_011
        const descendantPid = 3_900_012
        const simulation = simulatedWindowsCleanup({
          leaderPid,
          descendantPids: [descendantPid],
          onTaskkill: ({ pid, force }, { living }) => {
            if (pid === leaderPid && !force) {
              throw new Error("simulated taskkill spawn timeout")
            }
            if (pid === leaderPid && force) living.delete(pid)
            return { status: 0, signal: null, stdout: "", stderr: "" }
          },
        })
        await assert.rejects(
          terminateProcess({ pid: leaderPid }, {}, simulation.control),
          (error) => {
            assert.match(error.message, /simulated taskkill spawn timeout/)
            assert.ok(error.message.includes(String(descendantPid)))
            return true
          }
        )
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === leaderPid && call.force))
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === descendantPid && call.force))
        assert.equal(simulation.living.has(descendantPid), true)
        assertSimulatedWindowsCommandsBounded(simulation)
      },
    ],
    [
      "exited leader does not hide a surviving descendant",
      async () => {
        const leaderPid = 3_900_021
        const descendantPid = 3_900_022
        const simulation = simulatedWindowsCleanup({
          leaderPid,
          descendantPids: [descendantPid],
          leaderAlive: false,
          onTaskkill: ({ pid, force }, { living }) => {
            if (pid === leaderPid) {
              return {
                status: 128,
                signal: null,
                stdout: "",
                stderr: "simulated leader not found",
              }
            }
            if (force) living.delete(pid)
          },
        })
        await terminateProcess({ pid: leaderPid }, {}, simulation.control)
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === descendantPid && call.force))
        assert.equal(simulation.living.size, 0)
        assertSimulatedWindowsCommandsBounded(simulation)
      },
    ],
    [
      "surviving descendant after forced cleanup rejects",
      async () => {
        const leaderPid = 3_900_031
        const descendantPid = 3_900_032
        const simulation = simulatedWindowsCleanup({
          leaderPid,
          descendantPids: [descendantPid],
          onTaskkill: () => ({ status: 0, signal: null, stdout: "", stderr: "" }),
        })
        await assert.rejects(
          terminateProcess({ pid: leaderPid }, {}, simulation.control),
          (error) => {
            assert.match(error.message, /surviv|did not terminate|could not verify/i)
            assert.ok(error.message.includes(String(descendantPid)))
            return true
          }
        )
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === descendantPid && call.force))
        assert.equal(simulation.living.has(descendantPid), true)
        assertSimulatedWindowsCommandsBounded(simulation)
      },
    ],
    [
      "descendant discovered after the initial snapshot is forced and verified",
      async () => {
        const leaderPid = 3_900_041
        const descendantPid = 3_900_042
        const simulation = simulatedWindowsCleanup({
          leaderPid,
          lateDescendant: {
            pid: descendantPid,
            parentPid: leaderPid,
            revealOnInspection: 3,
          },
        })
        await terminateProcess({ pid: leaderPid }, {}, simulation.control)
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === descendantPid && call.force))
        assert.equal(simulation.living.size, 0)
        assertSimulatedWindowsCommandsBounded(simulation)
      },
    ],
    [
      "inspection failure fails closed with bounded commands",
      async () => {
        const leaderPid = 3_900_051
        const simulation = simulatedWindowsCleanup({
          leaderPid,
          inspectionError: "simulated tree inspection timeout",
        })
        await assert.rejects(
          terminateProcess({ pid: leaderPid }, {}, simulation.control),
          /simulated tree inspection timeout/
        )
        assert.ok(simulation.taskkillCalls.some((call) => call.pid === leaderPid && call.force))
        assertSimulatedWindowsCommandsBounded(simulation)
      },
    ],
  ]
  for (const [name, run] of tests) {
    try {
      await run()
      console.log(`PASS: simulated Windows ${name}`)
    } catch (error) {
      failures.push(`${name}: ${error.message}`)
    }
  }
  assert.deepEqual(failures, [])
}

const DEADLINE_PROBE_SOURCE = `
import { createServer } from "node:http"
if (process.argv.includes("--version")) {
  console.log("opencode v2.5.1")
  process.exit(0)
}
const args = process.argv.slice(2)
const port = Number(args[args.indexOf("--port") + 1])
const server = createServer((request, response) => {
  if (request.url.startsWith("/api/event")) return
  if (request.url.startsWith("/api/info")) {
    if (process.env.OMAGENTS_V2_FAKE_STALL_INFO === "1") return
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ version: "2.5.1", pid: process.pid }))
    return
  }
  response.writeHead(404)
  response.end()
})
server.listen(port, "127.0.0.1")
`

function delay(timeoutMs) {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs))
}

async function withRejectingDeadline(promise, timeoutMs, message, onTimeout) {
  let timeout
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      const error = new Error(message)
      try {
        onTimeout?.(error)
        reject(error)
      } catch (callbackError) {
        reject(callbackError)
      }
    }, timeoutMs)
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timeout)
  }
}

async function runDeadlineChild(binary, { scenarioMs, overallMs, expected }) {
  const child = spawn(
    process.execPath,
    [path.join(HERE, "run.js"), "--scenario=1", "--fixture-failure=stall-info"],
    {
      env: {
        ...process.env,
        OMAGENTS_OPENCODE_BIN: binary,
        OMAGENTS_V2_FAKE_STALL_INFO: "1",
        OMAGENTS_V2_TEST_STARTUP_TIMEOUT_MS: "5000",
        OMAGENTS_V2_TEST_SCENARIO_TIMEOUT_MS: String(scenarioMs),
        OMAGENTS_V2_TEST_OVERALL_TIMEOUT_MS: String(overallMs),
      },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }
  )
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk.toString()))
  child.stderr.on("data", (chunk) => (output += chunk.toString()))
  const started = Date.now()
  try {
    const exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }))
      child.once("error", (error) => resolve({ error }))
    })
    const result = await Promise.race([exited, delay(1_500).then(() => "watchdog")])
    assert.notEqual(
      result,
      "watchdog",
      `${expected} did not reject before the independent 1500ms watchdog`
    )
    assert.notEqual(result.code, 0, `${expected} unexpectedly passed`)
    assert.match(output, expected)
    assert.ok(Date.now() - started < 1_500)
    console.log(
      JSON.stringify({
        deadline: String(expected),
        exitCode: result.code,
        elapsedMs: Date.now() - started,
        output: output.slice(0, 2_000),
      })
    )
  } finally {
    await terminateProcess(child, { force: true })
  }
}

async function deadlineProbe() {
  const parent = opencodeTemporaryParent()
  mkdirSync(parent, { recursive: true })
  const root = realpathSync(mkdtempSync(path.join(parent, "opencode-v2-deadline-probe-")))
  const failures = []
  try {
    const binary = probeExecutable(root, "deadline-host", DEADLINE_PROBE_SOURCE)
    const environment = isolatedEnvironment(root, "http://127.0.0.1:1")
    const world = new ScenarioWorld(binary, root, { close: async () => {} }, environment)
    try {
      const started = Date.now()
      const outcome = await Promise.race([
        world.start({ timeoutMs: 750 }).then(
          () => ({ status: "resolved" }),
          (error) => ({ status: "rejected", error })
        ),
        delay(2_000).then(() => ({ status: "watchdog" })),
      ])
      assert.equal(outcome.status, "rejected", "stalled event handshake did not reject")
      assert.match(outcome.error.message, /startup|event stream/i)
      assert.ok(Date.now() - started < 2_000)
      console.log("PASS: event handshake has an independent startup deadline")
    } catch (error) {
      failures.push(`event-startup: ${error.message}`)
    } finally {
      await world.close()
    }

    for (const test of [
      {
        name: "scenario-startup",
        scenarioMs: 200,
        overallMs: 5_000,
        expected: /Scenario deadline expired: Primary multi-step and idle/,
      },
      {
        name: "overall",
        scenarioMs: 5_000,
        overallMs: 200,
        expected: /Overall offline gate deadline expired/,
      },
    ]) {
      try {
        await runDeadlineChild(binary, test)
        console.log(`PASS: ${test.name} deadline rejects a stalled startup`)
      } catch (error) {
        failures.push(`${test.name}: ${error.message}`)
      }
    }
    assert.deepEqual(failures, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function evidenceFileProbe() {
  const parent = opencodeTemporaryParent()
  mkdirSync(parent, { recursive: true })
  const root = realpathSync(mkdtempSync(path.join(parent, "opencode-v2-evidence-probe-")))
  try {
    const missing = path.join(root, "missing.jsonl")
    const malformed = path.join(root, "malformed.jsonl")
    writeFileSync(malformed, '{"type":"event"}\nnot-json\n')
    assert.throws(() => readJsonLines(missing), /ENOENT|missing/i)
    assert.throws(() => readJsonLines(malformed), /malformed|JSON|position/i)
    assert.deepEqual(readJsonLines(missing, { allowMissing: true }), [])
    console.log("PASS: strict final and polling-time fixture evidence reads")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function temporaryPathProbe() {
  const injectedTmp = path.join("injected", "tmp")
  assert.equal(
    opencodeTemporaryParent({
      platform: "linux",
      temporaryDirectory: path.join("ignored", "tmp"),
    }),
    "/tmp/opencode"
  )
  for (const platform of ["darwin", "win32"]) {
    assert.equal(
      opencodeTemporaryParent({ platform, temporaryDirectory: injectedTmp }),
      path.join(injectedTmp, "opencode"),
      `${platform} must select the injected temporary directory`
    )
  }
  console.log("PASS: Linux and simulated non-Linux temporary parent selection")
}

function printDiagnostics(root, error) {
  console.error(error.stack || error.message)
  for (const file of ["host.log", "fixture.jsonl", "model-requests.jsonl", "model-actions.jsonl"]) {
    const filePath = path.join(root, "evidence", file)
    try {
      const text = readFileSync(filePath, "utf8")
      const bounded =
        text.length > 500_000 ? `${text.slice(0, 500_000)}\n[diagnostic truncated]` : text
      console.error(`--- ${file} ---\n${bounded}`)
    } catch {
      // Diagnostics are best effort; the original failure remains authoritative.
    }
  }
}

async function main() {
  const binary = process.env.OMAGENTS_OPENCODE_BIN || "opencode"
  const version = exactHostVersion(binary)
  console.log(`Host gate: ${version}`)
  const temporaryParent = opencodeTemporaryParent()
  mkdirSync(temporaryParent, { recursive: true })

  if (process.argv.includes("--smoke")) {
    const root = realpathSync(mkdtempSync(path.join(temporaryParent, "opencode-v2-smoke-")))
    try {
      await smoke(binary, root)
    } catch (error) {
      printDiagnostics(root, error)
      process.exitCode = 1
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    return
  }

  const scenarios = [
    [
      "Primary multi-step and idle",
      async (world) => {
        world.model.requestPlan.boardActions.primary = [
          { type: "tool", name: "parallel_status", input: {} },
          { type: "hold", gate: "primary-final" },
        ]
        return scenarioPrimaryMultiStep(world)
      },
    ],
    ["Primary-only composition", scenarioPrimaryOnly],
    [
      "Execution outcomes",
      async (world) => {
        world.model.requestPlan.boardActions.httpfail = [{ type: "fail", status: 400 }]
        world.model.requestPlan.boardActions.interrupted = [
          { type: "hold", gate: "interrupt-parent" },
        ]
        return scenarioExecutionOutcomes(world, world.model.requestPlan)
      },
    ],
    [
      "Compaction and revert",
      async (world) => {
        world.model.requestPlan.boardActions.compact = [{ type: "fail", status: 400 }]
        world.model.requestPlan.compactionActions.default = [
          { type: "final", text: VALID_COMPACTION },
          { type: "final", text: "invalid compaction template" },
        ]
        return scenarioCompactionRevert(world)
      },
    ],
    [
      "Restart after injected",
      async (world) => {
        world.model.requestPlan.boardActions.restart = [
          { type: "hold", gate: "restart-before-idle" },
        ]
        return scenarioRestartInjected(world, world.model.requestPlan)
      },
    ],
    [
      "Later-hook mutation",
      async (world) => {
        world.model.requestPlan.boardActions.mutated = [{ type: "hold", gate: "mutation-final" }]
        return scenarioLaterHookMutation(world)
      },
    ],
    [
      "Child shutdown and restart",
      async (world) => {
        world.model.requestPlan.childActions.shutdown = [
          { type: "hold", gate: "shutdown-child" },
          { type: "final", text: "child result shutdown" },
        ]
        return scenarioChildShutdown(world)
      },
    ],
    [
      "Fork with copied history",
      async (world) => {
        world.model.requestPlan.boardActions.forksource = [{ type: "hold", gate: "fork-source" }]
        return scenarioForkCopiedHistory(world)
      },
    ],
  ]

  const scenarioArgument = process.argv.find((argument) => argument.startsWith("--scenario="))
  const scenarioNumber = scenarioArgument ? Number(scenarioArgument.slice("--scenario=".length)) : 0
  if (
    !Number.isInteger(scenarioNumber) ||
    scenarioNumber < 0 ||
    scenarioNumber > scenarios.length
  ) {
    fail(`Unknown scenario selection: ${scenarioArgument}`)
  }
  const selectedScenarios = scenarioNumber ? [scenarios[scenarioNumber - 1]] : scenarios
  const failureArgument = process.argv.find((argument) => argument.startsWith("--fixture-failure="))
  const fixtureFailure = failureArgument?.slice("--fixture-failure=".length) || ""

  const summary = []
  let activeWorld
  let activeRoot
  let activeController
  const gate = (async () => {
    for (const [name, run] of selectedScenarios) {
      const root = realpathSync(mkdtempSync(path.join(temporaryParent, "opencode-v2-board-")))
      activeRoot = root
      activeController = new AbortController()
      try {
        const options = {
          ...(name === "Later-hook mutation" ? { mutation: "remove-outcome-details" } : {}),
          fixtureFailure,
          controller: activeController,
        }
        const work = (async () => {
          activeWorld = await ScenarioWorld.create(binary, root, options)
          throwIfAborted(activeController.signal)
          await activeWorld.start()
          return run(activeWorld)
        })()
        const details = await withRejectingDeadline(
          work,
          SCENARIO_TIMEOUT_MS,
          `Scenario deadline expired: ${name}`,
          (error) => activeController.abort(error)
        )
        const fixtureEvidence = validateFixtureEvidence(activeWorld)
        summary.push({ scenario: name, status: "PASS", details: { ...details, fixtureEvidence } })
        console.log(`PASS: ${name}`)
      } catch (error) {
        summary.push({ scenario: name, status: "FAIL", error: error.message })
        printDiagnostics(root, error)
        throw error
      } finally {
        await activeWorld?.close()
        activeWorld = undefined
        activeRoot = undefined
        activeController = undefined
        rmSync(root, { recursive: true, force: true })
      }
    }
  })()
  try {
    await withRejectingDeadline(
      gate,
      OVERALL_TIMEOUT_MS,
      "Overall offline gate deadline expired",
      (error) => activeController?.abort(error)
    )
    console.log(JSON.stringify({ host: version, result: "PASS", scenarios: summary }, null, 2))
  } catch (error) {
    console.error(JSON.stringify({ host: version, result: "FAIL", scenarios: summary }, null, 2))
    process.exitCode = 1
  } finally {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort(new Error("offline gate cleanup"))
    }
    if (activeWorld) await activeWorld.close()
    if (activeRoot) rmSync(activeRoot, { recursive: true, force: true })
  }
}

if (process.argv.includes("--self-test=evidence-files")) {
  await evidenceFileProbe()
} else if (process.argv.includes("--self-test=cleanup")) {
  await cleanupProbe()
} else if (process.argv.includes("--self-test=windows-cleanup")) {
  await windowsCleanupProbe()
} else if (process.argv.includes("--self-test=deadlines")) {
  await deadlineProbe()
} else if (process.argv.includes("--self-test=temporary-paths")) {
  temporaryPathProbe()
} else {
  await main()
}
