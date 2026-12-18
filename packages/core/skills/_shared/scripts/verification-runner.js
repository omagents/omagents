#!/usr/bin/env node

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { pathToFileURL } from "node:url"

export const VERIFICATION_SCHEMA_VERSION = 1

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex")
}

export function hashFile(filePath) {
  return sha256(fs.readFileSync(filePath))
}

function portablePath(filePath) {
  return filePath.split(path.sep).join("/")
}

function writeJsonNoClobber(filePath, value) {
  const absolute = path.resolve(filePath)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  if (fs.existsSync(absolute)) throw new Error(`Evidence destination already exists: ${absolute}`)
  const temporary = `${absolute}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    fs.linkSync(temporary, absolute)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export function parseArgv(value) {
  const argv = typeof value === "string" ? JSON.parse(value) : value
  if (
    !Array.isArray(argv) || argv.length === 0 ||
    argv.some((argument) => typeof argument !== "string") ||
    argv.some((argument) => argument.includes("\0")) || argv[0].length === 0
  ) {
    throw new TypeError("argv must be a non-empty JSON array of strings")
  }
  return [...argv]
}

function npmScriptCommand(script, options) {
  const executableDirectory = path.dirname(options.execPath)
  const candidates = [
    options.env.npm_execpath,
    path.join(executableDirectory, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(executableDirectory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(executableDirectory, "..", "node_modules", "npm", "bin", "npm-cli.js"),
  ]
  const npmCli = candidates.find(
    (candidate) => candidate && /\.[cm]?js$/i.test(candidate) && fs.existsSync(candidate)
  )
  if (!npmCli) {
    throw new Error(`Cannot discover npm's JavaScript CLI for package:${script}; set npm_execpath to npm-cli.js`)
  }
  return [options.execPath, npmCli, "run", script]
}

function hasPytestConfiguration(cwd) {
  if (fs.existsSync(path.join(cwd, "pytest.ini"))) return true
  const checks = [
    ["pyproject.toml", /^\s*\[tool\.pytest(?:\.|\])/m],
    ["tox.ini", /^\s*\[pytest\]\s*$/m],
    ["setup.cfg", /^\s*\[tool:pytest\]\s*$/m],
  ]
  return checks.some(([name, pattern]) => {
    const filePath = path.join(cwd, name)
    return fs.existsSync(filePath) && pattern.test(fs.readFileSync(filePath, "utf8"))
  })
}

/** Discover declared commands only; trusted plans retain the resolved argv. */
export function discoverVerificationCommands({
  cwd = process.cwd(), scripts = ["test"], env = process.env,
  platform = process.platform, execPath = process.execPath,
} = {}) {
  const root = path.resolve(cwd)
  const options = { env, platform, execPath }
  const commands = []
  const packagePath = path.join(root, "package.json")
  const requestedScripts = [...new Set(scripts)]
  if (fs.existsSync(packagePath)) {
    const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"))
    for (const script of requestedScripts) {
      if (manifest.scripts && Object.hasOwn(manifest.scripts, script) &&
          typeof manifest.scripts[script] === "string" && manifest.scripts[script].trim()) {
        commands.push({ name: `package:${script}`, argv: npmScriptCommand(script, options) })
      }
    }
  }
  if (requestedScripts.includes("test") && hasPytestConfiguration(root)) {
    const python = env.OMAGENTS_TEST_PYTHON || (platform === "win32" ? "python" : "python3")
    commands.push({ name: "pytest", argv: [python, "-m", "pytest"] })
  }
  return commands
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

function isExcluded(candidate, excluded) {
  return excluded.some((entry) => candidate === entry || candidate.startsWith(`${entry}${path.sep}`))
}

function lstatIfExists(absolute) {
  try {
    return fs.lstatSync(absolute)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

function nearestExistingPath(absolute) {
  let current = absolute
  while (!lstatIfExists(current)) {
    const parent = path.dirname(current)
    if (parent === current) throw new Error(`No existing ancestor for artifact: ${absolute}`)
    current = parent
  }
  return current
}

function assertRealContainment(root, realRoot, absolute, { followFinalSymlink = true } = {}) {
  const existing = nearestExistingPath(absolute)
  let real
  try {
    real = fs.realpathSync(existing)
  } catch (error) {
    throw new Error(`Cannot resolve artifact containment for ${absolute}: ${error.message}`)
  }
  if (!followFinalSymlink && existing === absolute && lstatIfExists(absolute)?.isSymbolicLink()) {
    real = fs.realpathSync(path.dirname(absolute))
  }
  if (!isInside(realRoot, real)) {
    throw new RangeError(`Artifact resolves outside the project: ${path.relative(root, absolute)}`)
  }
}

function identityFields(stat) {
  const fields = {}
  if (typeof stat.dev === "number" && Number.isFinite(stat.dev)) fields.dev = String(stat.dev)
  if (typeof stat.ino === "number" && Number.isFinite(stat.ino)) fields.ino = String(stat.ino)
  if (typeof stat.mode === "number" && Number.isFinite(stat.mode)) fields.mode = String(stat.mode)
  if (typeof stat.uid === "number" && Number.isFinite(stat.uid)) fields.uid = String(stat.uid)
  if (typeof stat.gid === "number" && Number.isFinite(stat.gid)) fields.gid = String(stat.gid)
  if (!stat.isDirectory()) {
    if (typeof stat.nlink === "number" && Number.isFinite(stat.nlink)) fields.nlink = stat.nlink
    if (Number.isFinite(stat.mtimeMs)) fields.mtimeMs = stat.mtimeMs
    if (Number.isFinite(stat.ctimeMs)) fields.ctimeMs = stat.ctimeMs
  }
  // Directory nlink semantics vary by filesystem and can change when our own
  // excluded evidence is written. Tree entries are observed directly instead.
  return fields
}

function hashArtifact(root, realRoot, absolute, output, excluded, traverse = true) {
  if (isExcluded(absolute, excluded)) return
  const stat = lstatIfExists(absolute)
  if (!stat) return
  const relative = portablePath(path.relative(root, absolute)) || "."
  if (stat.isSymbolicLink()) {
    assertRealContainment(root, realRoot, absolute, { followFinalSymlink: false })
    let resolvedTarget = null
    let targetInsideProject = null
    try {
      resolvedTarget = fs.realpathSync(absolute)
      targetInsideProject = isInside(realRoot, resolvedTarget)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    output.set(relative, {
      path: relative, type: "symlink", target: fs.readlinkSync(absolute),
      resolvedTarget, targetInsideProject, ...identityFields(stat),
    })
    return
  }
  assertRealContainment(root, realRoot, absolute)
  if (stat.isFile()) {
    output.set(relative, {
      path: relative, type: "file", size: stat.size, sha256: hashFile(absolute),
      ...identityFields(stat),
    })
    return
  }
  if (!stat.isDirectory()) {
    output.set(relative, {
      path: relative,
      type: "special",
      mode: String(stat.mode),
      rdev: String(stat.rdev),
      ...identityFields(stat),
    })
    return
  }
  output.set(relative, { path: relative, type: "directory", ...identityFields(stat) })
  if (!traverse) return
  const entries = fs.readdirSync(absolute, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    const traverseChild = entry.name !== ".git" && entry.name !== "node_modules"
    hashArtifact(root, realRoot, path.join(absolute, entry.name), output, excluded, traverseChild)
  }
}

/** Observe files, link targets, and supported identities without traversing links. */
export function snapshotArtifacts({ cwd = process.cwd(), artifacts = ["."], excludedPaths = [] } = {}) {
  const root = path.resolve(cwd)
  const realRoot = fs.realpathSync(nearestExistingPath(root))
  const excluded = excludedPaths.map((entry) => path.resolve(root, entry))
  const output = new Map()
  for (const artifact of artifacts) {
    const absolute = path.resolve(root, artifact)
    if (!isInside(root, absolute)) throw new RangeError(`Artifact must stay inside the project: ${artifact}`)
    hashArtifact(root, realRoot, absolute, output, excluded)
  }
  return [...output.values()].sort((left, right) => left.path.localeCompare(right.path))
}

export function diffArtifactSnapshots(before, after) {
  const beforeByPath = new Map(before.map((entry) => [entry.path, entry]))
  const afterByPath = new Map(after.map((entry) => [entry.path, entry]))
  const paths = [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort()
  const changes = []
  for (const artifactPath of paths) {
    const previous = beforeByPath.get(artifactPath) || null
    const current = afterByPath.get(artifactPath) || null
    if (JSON.stringify(previous) === JSON.stringify(current)) continue
    changes.push({
      path: artifactPath,
      change: !previous ? "added" : !current ? "removed" : "modified",
      before: previous, after: current,
    })
  }
  return changes
}

function normalizeCommand(command, index, prefix = "command") {
  if (Array.isArray(command)) return { name: `${prefix}-${index + 1}`, argv: parseArgv(command) }
  if (command && typeof command === "object") {
    return {
      name: typeof command.name === "string" && command.name ? command.name : `${prefix}-${index + 1}`,
      argv: parseArgv(command.argv),
    }
  }
  throw new TypeError("Each verification command must be an argv array or command object")
}

function normalizeExecution(execution, index) {
  if (!execution || typeof execution !== "object" || Array.isArray(execution)) {
    throw new TypeError("Each execution must be an object with findingId and exact argv")
  }
  if (typeof execution.findingId !== "string" || !execution.findingId.trim()) {
    throw new TypeError(`Execution ${index + 1} requires a non-empty findingId`)
  }
  return { findingId: execution.findingId, ...normalizeCommand(execution, index, "execution") }
}

function normalizeCollector(collector, index) {
  if (!collector || typeof collector !== "object" || Array.isArray(collector) ||
      typeof collector.id !== "string" || !collector.id.trim()) {
    throw new TypeError(`Collector ${index + 1} requires a non-empty id`)
  }
  return {
    collectorId: collector.id,
    required: collector.required !== false,
    declaredStatus: collector.status,
    declaredLogs: collector.logs || null,
    ...normalizeCommand({ name: `collector:${collector.id}`, argv: collector.argv }, index, "collector"),
  }
}

function commandFailureExitCode(result) {
  if (Number.isInteger(result.exitCode) && result.exitCode !== 0) return result.exitCode
  if (result.timedOut) return 124
  if (result.spawnError) return 127
  return 1
}

function notRunResult(command, kind = "command") {
  return {
    ...(kind === "execution" ? { findingId: command.findingId } : {}),
    ...(kind === "collector" ? {
      collectorId: command.collectorId, required: command.required,
      declaredStatus: command.declaredStatus, evidenceError: null,
    } : {}),
    name: command.name, argv: command.argv, status: "not-run", startedAt: null,
    durationMs: 0, exitCode: null, signal: null, timedOut: false, spawnError: null,
    terminationError: null, logError: null, logs: null,
  }
}

function errorDetails(error) {
  return { name: error.name, message: error.message, code: error.code || null }
}

function lifecycleError(phase, error) {
  return { phase, name: error.name, message: error.message }
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    if (error.code === "EPERM") return true
    throw error
  }
}

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function waitForPosixGroup(pid, deadline) {
  while (Date.now() <= deadline) {
    if (!processGroupExists(pid)) return true
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await pause(Math.min(10, remaining))
  }
  return !processGroupExists(pid)
}

function predeterminedLogs(reportPath, logDirectory, prefix, index) {
  const stem = `${prefix}-${String(index + 1).padStart(2, "0")}`
  const stdoutPath = path.join(logDirectory, `${stem}.stdout.log`)
  const stderrPath = path.join(logDirectory, `${stem}.stderr.log`)
  return {
    stdoutPath, stderrPath, stdoutFd: null, stderrFd: null,
    stdoutHash: crypto.createHash("sha256"), stderrHash: crypto.createHash("sha256"),
    logs: {
      stdout: portablePath(path.relative(path.dirname(reportPath), stdoutPath)),
      stderr: portablePath(path.relative(path.dirname(reportPath), stderrPath)),
      stdoutSha256: null, stderrSha256: null,
    },
  }
}

function executeCommand({
  command, cwd, env, timeoutMs, killGraceMs, treeSettleMs, descriptor,
  echo, kind = "command", platform = process.platform, logWriter = fs.writeSync,
}) {
  const { stdoutPath, stderrPath, logs } = descriptor
  const stdoutFd = descriptor.stdoutFd
  const stderrFd = descriptor.stderrFd
  const startedAt = new Date().toISOString()
  const started = Date.now()

  return new Promise((resolve) => {
    let finished = false
    let timedOut = false
    let timer = null
    let escalationTimer = null
    let terminationError = null
    let spawnError = null
    let logError = null
    let closeDetails = null
    let settlementPromise = null
    let child

    const terminateWindows = (force) => new Promise((settled) => {
      if (!child?.pid) {
        settled()
        return
      }
      const argv = ["/pid", String(child.pid), "/T"]
      if (force) argv.push("/F")
      let killer
      let deadline = null
      let complete = false
      const finishTermination = () => {
        if (complete) return
        complete = true
        if (deadline) clearTimeout(deadline)
        settled()
      }
      try {
        killer = spawn("taskkill", argv, { shell: false, windowsHide: true, stdio: "ignore" })
      } catch (error) {
        terminationError ||= `taskkill failed: ${error.message}`
        finishTermination()
        return
      }
      killer.once("error", (error) => {
        terminationError ||= `taskkill failed: ${error.message}`
        finishTermination()
      })
      killer.once("close", (code) => {
        if (code !== 0 && code !== 128) terminationError ||= `taskkill exited with code ${code}`
        finishTermination()
      })
      const taskkillBudgetMs = Math.max(1, Math.min(treeSettleMs, 1000))
      deadline = setTimeout(() => {
        terminationError ||= `taskkill settlement deadline expired after ${taskkillBudgetMs}ms`
        try {
          killer.kill("SIGKILL")
        } catch {
          // The bounded error above is authoritative even if direct cleanup fails.
        }
        finishTermination()
      }, taskkillBudgetMs)
    })

    const terminateTree = (force) => {
      if (!child?.pid) return Promise.resolve()
      if (platform === "win32") return terminateWindows(force)
      try {
        process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM")
      } catch (error) {
        if (error.code !== "ESRCH") {
          terminationError ||= `Process-tree termination failed: ${error.message}`
          try {
            child.kill(force ? "SIGKILL" : "SIGTERM")
          } catch (fallbackError) {
            if (fallbackError.code !== "ESRCH") {
              terminationError ||= `Direct-child termination failed: ${fallbackError.message}`
            }
          }
        }
      }
      return Promise.resolve()
    }

    const settleAfterLeaderClose = async () => {
      if (!child?.pid) return
      if (platform === "win32") {
        if (timedOut) await terminateWindows(true)
        terminationError ||= 
          "Reliable process-tree settlement cannot be established after leader exit on Windows"
        return
      }
      const deadline = Date.now() + treeSettleMs
      let groupPresent
      try {
        groupPresent = processGroupExists(child.pid)
      } catch (error) {
        terminationError ||= `Cannot inspect spawned process tree: ${error.message}`
        await terminateTree(true)
        return
      }
      if (!groupPresent) return
      if (!timedOut) terminationError ||= "Leader exited with surviving process-tree descendants"
      await terminateTree(false)
      try {
        const gracefulDeadline = Math.min(deadline, Date.now() + killGraceMs)
        groupPresent = !(await waitForPosixGroup(child.pid, gracefulDeadline))
        if (groupPresent) {
          await terminateTree(true)
          groupPresent = !(await waitForPosixGroup(child.pid, deadline))
        }
        if (groupPresent) {
          terminationError ||= `Process-tree settlement deadline expired after ${treeSettleMs}ms`
        }
      } catch (error) {
        terminationError ||= `Cannot confirm process-tree settlement: ${error.message}`
        await terminateTree(true)
      }
    }

    const settleOnce = () => {
      settlementPromise ||= settleAfterLeaderClose()
      return settlementPromise
    }

    const writeLog = (fd, chunk, which) => {
      try {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        let offset = 0
        while (offset < bytes.length) {
          const remaining = bytes.subarray(offset)
          const written = logWriter(fd, remaining)
          if (!Number.isInteger(written) || written <= 0 || written > remaining.length) {
            throw new Error(`Log writer stalled or returned an invalid byte count: ${written}`)
          }
          descriptor[which].update(remaining.subarray(0, written))
          offset += written
        }
        if (echo) (which === "stdoutHash" ? process.stdout : process.stderr).write(bytes)
      } catch (error) {
        logError ||= errorDetails(error)
        terminationError ||= `Cannot retain ${which === "stdoutHash" ? "stdout" : "stderr"} log: ${error.message}`
        void terminateTree(true)
      }
    }

    const closeDescriptors = () => {
      for (const [field, fd] of [["stdoutFd", stdoutFd], ["stderrFd", stderrFd]]) {
        if (fd === null || fd === undefined) continue
        try {
          fs.closeSync(fd)
        } catch (error) {
          logError ||= errorDetails(error)
          terminationError ||= `Cannot finalize command logs: ${error.message}`
        }
        descriptor[field] = null
      }
    }

    const finish = async () => {
      if (finished || !closeDetails) return
      finished = true
      try {
        await settleOnce()
      } catch (error) {
        terminationError ||= `Process-tree settlement failed: ${error.message}`
      }
      if (timer) clearTimeout(timer)
      if (escalationTimer) clearTimeout(escalationTimer)
      closeDescriptors()
      logs.stdoutSha256 = descriptor.stdoutHash.digest("hex")
      logs.stderrSha256 = descriptor.stderrHash.digest("hex")
      for (const [filePath, expected, label] of [
        [stdoutPath, logs.stdoutSha256, "stdout"], [stderrPath, logs.stderrSha256, "stderr"],
      ]) {
        try {
          if (hashFile(filePath) !== expected) throw new Error("retained bytes do not match streamed hash")
        } catch (error) {
          logError ||= errorDetails(error)
          terminationError ||= `Cannot validate retained ${label} log: ${error.message}`
        }
      }
      const details = closeDetails
      const failed = Boolean(spawnError || terminationError || logError || details.signal ||
        details.exitCode !== 0 || timedOut)
      resolve({
        ...(kind === "execution" ? { findingId: command.findingId } : {}),
        ...(kind === "collector" ? {
          collectorId: command.collectorId, required: command.required,
          declaredStatus: command.declaredStatus, evidenceError: null,
        } : {}),
        name: command.name, argv: command.argv, status: failed ? "failed" : "completed",
        startedAt, durationMs: Date.now() - started, exitCode: details.exitCode,
        signal: details.signal || null, timedOut, spawnError, terminationError, logError, logs,
      })
    }

    try {
      child = spawn(command.argv[0], command.argv.slice(1), {
        cwd, env, shell: false, windowsHide: true,
        detached: platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      spawnError = errorDetails(error)
      writeLog(stderrFd, `[verification-runner] ${error.name}: ${error.message}\n`, "stderrHash")
      closeDetails = { exitCode: null, signal: null }
      void finish()
      return
    }

    child.stdout.on("data", (chunk) => writeLog(stdoutFd, chunk, "stdoutHash"))
    child.stderr.on("data", (chunk) => writeLog(stderrFd, chunk, "stderrHash"))
    child.on("error", (error) => {
      spawnError = errorDetails(error)
      writeLog(stderrFd, `[verification-runner] ${error.name}: ${error.message}\n`, "stderrHash")
      closeDetails ||= { exitCode: null, signal: null }
      void finish()
    })
    child.on("exit", () => {
      // A descendant can hold inherited pipes open long after its leader exits.
      // Start tree settlement at exit rather than letting close hide that lifetime.
      void settleOnce()
    })
    child.on("close", (exitCode, signal) => {
      closeDetails = { exitCode, signal }
      void finish()
    })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        void terminateTree(false)
        escalationTimer = setTimeout(() => void terminateTree(true), killGraceMs)
      }, timeoutMs)
    }
  })
}

function validateCollectorEvidence(result, command) {
  const errors = []
  if (command.declaredStatus !== "completed") {
    errors.push(`Declared collector status is ${command.declaredStatus || "missing"}`)
  }
  if (!command.declaredLogs) errors.push("Collector declaration has no retained log evidence")
  if (command.declaredLogs) {
    for (const [stream, hashField] of [["stdout", "stdoutSha256"], ["stderr", "stderrSha256"]]) {
      if (command.declaredLogs[hashField] !== result.logs?.[hashField]) {
        errors.push(`${stream} hash does not match the declared collector evidence`)
      }
    }
  }
  if (errors.length) {
    result.evidenceError = errors.join("; ")
    result.status = "failed"
  }
  return result
}

/**
 * Run predeclared commands with no-clobber evidence. The trusted maintenance
 * operation supplies its validated plan here; direct callers get execution
 * evidence only, not a trusted code-maintenance verification result.
 */
export async function runVerification({
  cwd = process.cwd(), output = ".omagents/code-maintenance/verification.json",
  commands = [], executions = [], collectors = [], discover = false, scripts = ["test"],
  artifacts = ["."], planPath = null, env = process.env, timeoutMs = 0,
  killGraceMs = 250, treeSettleMs = 1000, echo = true, reservedPaths = [],
  setupError = null, platform = process.platform, logWriter = fs.writeSync,
} = {}) {
  const root = path.resolve(cwd)
  const reportPath = path.resolve(root, output)
  const logDirectory = `${reportPath}.logs`
  const startedAt = new Date().toISOString()
  const results = []
  const executionResults = []
  const collectorResults = []
  const lifecycleErrors = []
  const descriptors = []
  const excludedPaths = [reportPath, ...reservedPaths.map((entry) => path.resolve(root, entry))]
  let commandsToRun = []
  let executionsToRun = []
  let collectorsToRun = []
  let discoveryError = null
  let plan = null
  let exitCode = 0
  let before = []
  let after = []
  let verificationBefore = []
  let verificationAfter = []
  let currentSnapshot = null
  let reportDestinationUsable = false

  const failLifecycle = (phase, error) => {
    lifecycleErrors.push(lifecycleError(phase, error))
    if (exitCode === 0) exitCode = 2
  }
  const closeDescriptor = (descriptor) => {
    for (const field of ["stdoutFd", "stderrFd"]) {
      const fd = descriptor[field]
      if (fd === null || fd === undefined) continue
      try {
        fs.closeSync(fd)
      } catch (error) {
        failLifecycle("setup-close-logs", error)
      }
      descriptor[field] = null
    }
  }
  const capture = () => snapshotArtifacts({ cwd: root, artifacts, excludedPaths })

  try {
    if (typeof logWriter !== "function") throw new TypeError("logWriter must be a function")
    if (!Number.isFinite(killGraceMs) || killGraceMs < 0) {
      throw new TypeError("killGraceMs must be a non-negative number")
    }
    if (!Number.isFinite(treeSettleMs) || treeSettleMs <= 0) {
      throw new TypeError("treeSettleMs must be a positive bounded number")
    }
    if (fs.existsSync(reportPath)) throw new Error(`Evidence destination already exists: ${reportPath}`)
    fs.mkdirSync(path.dirname(reportPath), { recursive: true })
    reportDestinationUsable = true
    for (const reserved of reservedPaths) {
      const absolute = path.resolve(root, reserved)
      if (fs.existsSync(absolute)) throw new Error(`Reserved evidence destination already exists: ${absolute}`)
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
    }
    if (planPath) {
      const absolutePlanPath = path.resolve(root, planPath)
      plan = { path: absolutePlanPath, sha256: hashFile(absolutePlanPath) }
    }
    const explicit = commands.map((command, index) => normalizeCommand(command, index))
    const discovered = discover ? discoverVerificationCommands({ cwd: root, scripts, env }) : []
    commandsToRun = [...discovered, ...explicit].map((command, index) => normalizeCommand(command, index))
    executionsToRun = executions.map(normalizeExecution)
    collectorsToRun = collectors.map(normalizeCollector)
    if (commandsToRun.length === 0) throw new Error("No verification checks were declared or discovered")
    if (setupError) throw new Error(setupError)

    const uniqueDestinations = new Set([
      reportPath,
      logDirectory,
      ...reservedPaths.map((entry) => path.resolve(root, entry)),
    ])
    if (uniqueDestinations.size !== 2 + reservedPaths.length) {
      throw new Error("Evidence report, log directory, and reserved destinations must be unique")
    }
    for (const [commandList, prefix] of [
      [collectorsToRun, "collector"], [executionsToRun, "execution"], [commandsToRun, "command"],
    ]) {
      commandList.forEach((command, index) => {
        const descriptor = predeterminedLogs(reportPath, logDirectory, prefix, index)
        for (const destination of [descriptor.stdoutPath, descriptor.stderrPath]) {
          if (uniqueDestinations.has(destination)) {
            throw new Error(`Shared evidence log destination: ${destination}`)
          }
          uniqueDestinations.add(destination)
        }
        descriptors.push(descriptor)
        excludedPaths.push(descriptor.stdoutPath, descriptor.stderrPath)
        command.logDescriptor = descriptor
      })
    }
    fs.mkdirSync(logDirectory)
    for (const descriptor of descriptors) {
      try {
        descriptor.stdoutFd = fs.openSync(descriptor.stdoutPath, "wx")
        descriptor.stderrFd = fs.openSync(descriptor.stderrPath, "wx")
      } catch (error) {
        closeDescriptor(descriptor)
        throw new Error(`Cannot preallocate ${descriptor.stdoutPath} or ${descriptor.stderrPath}: ${error.message}`)
      }
    }
  } catch (error) {
    discoveryError = errorDetails(error)
    failLifecycle("setup-preallocate-logs", error)
    for (const descriptor of descriptors) closeDescriptor(descriptor)
  }

  try {
    if (exitCode === 0) before = capture()
  } catch (error) {
    failLifecycle("before", error)
  }

  const runOne = async (command, index, kind) => {
    try {
      const result = await executeCommand({
        command, cwd: root, env, timeoutMs, killGraceMs, treeSettleMs,
        descriptor: command.logDescriptor, echo, kind, platform, logWriter,
      })
      if (result.logError) failLifecycle(`${kind}:${index + 1}:log-hash`, result.logError)
      return result
    } catch (error) {
      failLifecycle(`${kind}:${index + 1}:result`, error)
      return {
        ...notRunResult(command, kind), status: "failed", startedAt: new Date().toISOString(),
        spawnError: errorDetails(error), logs: null,
      }
    }
  }

  for (let index = 0; index < collectorsToRun.length; index += 1) {
    const command = collectorsToRun[index]
    if (exitCode !== 0) {
      collectorResults.push(notRunResult(command, "collector"))
      continue
    }
    const result = validateCollectorEvidence(await runOne(command, index, "collector"), command)
    collectorResults.push(result)
    if (result.status !== "completed") exitCode = commandFailureExitCode(result)
  }
  if (collectorResults.some((result) => result.status !== "not-run") && lifecycleErrors.length === 0) {
    try {
      currentSnapshot = capture()
      after = currentSnapshot
    } catch (error) {
      failLifecycle("after-collectors", error)
    }
  }

  if (exitCode === 0) {
    let previous = currentSnapshot || before
    for (let index = 0; index < executionsToRun.length; index += 1) {
      const execution = executionsToRun[index]
      if (exitCode !== 0) {
        executionResults.push({ ...notRunResult(execution, "execution"), artifacts: { before: [], after: [] }, changedArtifacts: [] })
        continue
      }
      const result = await runOne(execution, index, "execution")
      let executionAfter = []
      try {
        executionAfter = capture()
      } catch (error) {
        failLifecycle(`after-execution:${execution.findingId}`, error)
      }
      executionResults.push({
        ...result, artifacts: { before: previous, after: executionAfter },
        changedArtifacts: diffArtifactSnapshots(previous, executionAfter),
      })
      previous = executionAfter
      currentSnapshot = previous
      if (result.status !== "completed" && exitCode === 0) exitCode = commandFailureExitCode(result)
    }
  } else {
    for (const execution of executionsToRun) {
      executionResults.push({ ...notRunResult(execution, "execution"), artifacts: { before: [], after: [] }, changedArtifacts: [] })
    }
  }

  if (currentSnapshot) after = currentSnapshot
  else if (exitCode === 0) {
    try {
      after = capture()
    } catch (error) {
      failLifecycle("after-execution", error)
    }
  }
  if (exitCode === 0) verificationBefore = after

  for (let index = 0; index < commandsToRun.length; index += 1) {
    const command = commandsToRun[index]
    if (exitCode !== 0) {
      results.push(notRunResult(command))
      continue
    }
    const result = await runOne(command, index, "command")
    results.push(result)
    if (result.status !== "completed") exitCode = commandFailureExitCode(result)
  }

  for (const descriptor of descriptors) closeDescriptor(descriptor)
  if (results.some((result) => result.status !== "not-run")) {
    try {
      verificationAfter = capture()
    } catch (error) {
      failLifecycle("after-verification", error)
    }
  }

  if (plan?.path) {
    try {
      const finalPlanSha256 = hashFile(plan.path)
      if (finalPlanSha256 !== plan.sha256) {
        throw new Error("Plan bytes changed during command execution")
      }
    } catch (error) {
      failLifecycle("plan-finalization", error)
    }
  }

  const executedFindingIds = [...new Set(executionResults
    .filter((result) => result.status !== "not-run")
    .map((result) => result.findingId))].sort()
  const requiredCollectorIds = collectorsToRun.filter((collector) => collector.required)
    .map((collector) => collector.collectorId)
  const passed = exitCode === 0 && results.length > 0 &&
    results.every((result) => result.status === "completed") &&
    executionResults.every((result) => result.status === "completed") &&
    collectorResults.every((result) => result.status === "completed") &&
    lifecycleErrors.length === 0 && !discoveryError
  if (!passed && exitCode === 0) exitCode = 1
  const report = {
    schemaVersion: VERIFICATION_SCHEMA_VERSION, kind: "verification-report",
    status: passed ? "passed" : "failed", ok: passed, exitCode, startedAt,
    finishedAt: new Date().toISOString(), cwd: root, discoveryError, lifecycleErrors, plan,
    commands: results, executionCommands: executionResults, collectorCommands: collectorResults,
    requiredCollectorIds, executedFindingIds,
    artifacts: { before, after }, changedArtifacts: diffArtifactSnapshots(before, after),
    verificationArtifacts: { before: verificationBefore, after: verificationAfter },
    verificationChangedArtifacts: diffArtifactSnapshots(verificationBefore, verificationAfter),
  }
  if (!reportDestinationUsable) {
    throw new Error(`Cannot write failure report at unusable destination ${reportPath}: ${discoveryError?.message || "setup failed"}`)
  }
  try {
    writeJsonNoClobber(reportPath, report)
  } catch (error) {
    throw new Error(`Cannot finalize verification report ${reportPath}: ${error.message}`)
  }
  return { report, exitCode, reportPath, logDirectory, excludedPaths }
}

const HELP = `Usage:
  node verification-runner.js run [options] -- <executable> [argument ...]
  node verification-runner.js run [options] --argv '["executable","argument"]'
  node verification-runner.js run [options] --discover

Options:
  --cwd <directory>       Project directory (default: current directory)
  --output <file>         New no-clobber JSON report (default: .omagents/code-maintenance/verification.json)
  --artifact <path>       File/directory to observe; repeatable (default: project root)
  --plan <file>           Bind the report to a plan's SHA-256
  --execute <id> <json>   Execute an exact argv mutation bound to a finding ID; repeatable
  --argv <json>           Exact verification argv array; repeatable
  --discover              Run declared package scripts and pytest configuration; never fall back
  --script <name>         Package script to discover; repeatable (default: test)
  --timeout-ms <number>   Fail and terminate a command after this budget (default: no timeout)
  --kill-grace-ms <number> Grace before forced tree termination (default: 250)
  --tree-settle-ms <number> Total bounded descendant inspection/cleanup budget (default: 1000)

Commands use spawn with shell:false. No command chaining, silent fallback, or
missing-command success is supported. Every log is preallocated before any
command runs. Reports and logs are no-clobber: use a new destination per attempt.
Every leader exit and close triggers bounded process-tree inspection and cleanup
before snapshots. This version cannot produce verified results on Windows:
every executed command fails closed for lack of reliable tree-lifetime proof.
Direct JSON reports are execution evidence, not trusted verified
maintenance results; use code_maintenance_runner.js run-and-record for that.
`

function readOptionValue(args, index, option) {
  if (index + 1 >= args.length) throw new Error(`${option} requires a value`)
  return args[index + 1]
}

export async function main(args = process.argv.slice(2)) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP)
    return 0
  }
  if (args[0] !== "run") throw new Error(HELP)
  const options = { commands: [], executions: [], artifacts: [], scripts: [] }
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === "--") {
      options.commands.push(parseArgv(args.slice(index + 1)))
      break
    }
    if (argument === "--discover") {
      options.discover = true
      continue
    }
    const value = readOptionValue(args, index, argument)
    index += 1
    if (argument === "--cwd") options.cwd = value
    else if (argument === "--output") options.output = value
    else if (argument === "--artifact") options.artifacts.push(value)
    else if (argument === "--plan") options.planPath = value
    else if (argument === "--argv") options.commands.push(parseArgv(value))
    else if (argument === "--execute") {
      const argv = readOptionValue(args, index, "--execute argv")
      index += 1
      options.executions.push({ findingId: value, argv: parseArgv(argv) })
    } else if (argument === "--script") options.scripts.push(value)
    else if (["--timeout-ms", "--kill-grace-ms", "--tree-settle-ms"].includes(argument)) {
      const number = Number(value)
      if (!Number.isFinite(number) || number < 0 || (argument === "--tree-settle-ms" && number === 0)) {
        throw new Error(`${argument} must be a ${argument === "--tree-settle-ms" ? "positive" : "non-negative"} number`)
      }
      if (argument === "--timeout-ms") options.timeoutMs = number
      else if (argument === "--kill-grace-ms") options.killGraceMs = number
      else options.treeSettleMs = number
    } else throw new Error(`Unknown option: ${argument}`)
  }
  const result = await runVerification({
    ...options,
    artifacts: options.artifacts.length ? options.artifacts : ["."],
    scripts: options.scripts.length ? options.scripts : ["test"],
  })
  process.stdout.write(`${JSON.stringify({
    report: result.reportPath, status: result.report.status, exitCode: result.exitCode,
  })}\n`)
  return result.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (exitCode) => {
      process.exitCode = exitCode
    },
    (error) => {
      process.stderr.write(`[verification-runner] ${error.stack || error.message}\n`)
      process.exitCode = 2
    }
  )
}
