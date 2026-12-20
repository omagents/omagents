import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"

const IS_WIN = process.platform === "win32"
const VENV_BIN = IS_WIN ? "Scripts" : "bin"
const PYTHON_CMD = IS_WIN ? "python" : "python3"

export const AGENT_VENV = path.join(os.homedir(), ".venvs", "omagents")
export const AGENT_VENV_BIN = path.join(AGENT_VENV, VENV_BIN)
export const CORE_PYTHON_PACKAGES = Object.freeze([
  Object.freeze({ requirement: "jinja2", importName: "jinja2" }),
])

const PYTHON_PROBE = [
  "import json, sys, sysconfig",
  "print(json.dumps({",
  '  "version": ".".join(str(part) for part in sys.version_info[:3]),',
  '  "majorMinor": ".".join(str(part) for part in sys.version_info[:2]),',
  '  "prefix": sys.prefix,',
  '  "basePrefix": sys.base_prefix,',
  '  "executable": sys.executable,',
  '  "baseExecutable": getattr(sys, "_base_executable", sys.executable),',
  '  "purelib": sysconfig.get_path("purelib"),',
  '  "platlib": sysconfig.get_path("platlib"),',
  '  "sysPath": sys.path,',
  "}))",
].join("\n")

/**
 * A stored venv can outlive the interpreter it was created from. A package
 * manager upgrade (nix, Homebrew) that moves the base interpreter leaves the
 * environment's `python` pointing at a different minor version while its
 * `site-packages` stays on the old one, so pip and every installed package
 * silently vanish. These codes let callers classify the failure instead of
 * guessing from a message.
 */
export const PYTHON_VENV_CODES = Object.freeze({
  INTERPRETER_DRIFT: "ERR_PYTHON_VENV_INTERPRETER_DRIFT",
  PIP_MISSING: "ERR_PYTHON_VENV_PIP_MISSING",
})

export function getVenvPython(venvPath, platform = process.platform) {
  if (platform === "win32") {
    return path.win32.join(venvPath, "Scripts", "python.exe")
  }
  return path.join(venvPath, "bin", "python")
}

export function getProjectVenvPath(projectRoot) {
  return path.join(path.resolve(projectRoot), ".omagents", "venv")
}

export function defaultRunner(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const inherit = options.stdio === "inherit"
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr?.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("error", reject)
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function failureDetail(result) {
  return result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`
}

function assertSupportedPython(info, pythonPath) {
  const [major, minor] = info.majorMinor.split(".").map(Number)
  if (major < 3 || (major === 3 && minor < 11)) {
    throw new Error(`Python 3.11+ is required; ${pythonPath} reports ${info.version}`)
  }
}

export async function inspectPython(
  pythonPath,
  { runner = defaultRunner, env = process.env, cwd = process.cwd() } = {}
) {
  const result = await runner(pythonPath, ["-I", "-c", PYTHON_PROBE], { env, cwd })
  if (result.code !== 0) {
    throw new Error(`Unable to inspect Python at ${pythonPath}: ${failureDetail(result)}`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`Unable to parse Python inspection from ${pythonPath}: ${error.message}`)
  }
}

/** Read `pyvenv.cfg` without failing on a malformed or missing file. */
export function readVenvConfig(venvPath, fsImpl = fs) {
  const configPath = path.join(venvPath, "pyvenv.cfg")
  let text
  try {
    text = fsImpl.readFileSync(configPath, "utf8")
  } catch {
    return undefined
  }
  const config = { path: configPath }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match) config[match[1]] = match[2].trim()
  }
  return config
}

/** The command that recreates this venv; `pyvenv.cfg` records the real one. */
export function venvRemedy(venvPath, config, pythonCommand = PYTHON_CMD) {
  if (typeof config?.command === "string" && config.command.length > 0) return config.command
  return `${pythonCommand} -m venv --clear ${venvPath}`
}

/**
 * Classify a reused venv against the interpreter it now resolves to. Nothing is
 * changed here: detection is pure so a caller can decide between a silent
 * repair and an actionable failure.
 *
 * Only the interpreter version is compared. A site-packages path outside the
 * environment is normal on some platforms and is therefore not drift.
 */
export function detectVenvDrift({ venvPath, info, config, pythonCommand = PYTHON_CMD }) {
  if (!info) return undefined
  const declaredVersion = typeof config?.version === "string" ? config.version : undefined
  if (!declaredVersion) return undefined
  const declaredMajorMinor = declaredVersion.split(".").slice(0, 2).join(".")
  if (declaredMajorMinor === info.majorMinor) return undefined
  return {
    code: PYTHON_VENV_CODES.INTERPRETER_DRIFT,
    message: `Python venv ${venvPath} was created with ${declaredVersion}, but its interpreter now reports ${info.version}.`,
    declaredVersion,
    actualVersion: info.version,
    remedy: venvRemedy(venvPath, config, pythonCommand),
    repairable: process.platform !== "win32",
  }
}

/**
 * Point the venv's `bin/python3` link back at the interpreter recorded in
 * `pyvenv.cfg`. This is lossless: the absolute path a package manager wrapper
 * used to expose is replaced with the concrete interpreter it resolves to, so a
 * later wrapper upgrade cannot silently change the venv's Python again.
 */
export function repairVenvInterpreter({
  venvPath,
  config,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  if (platform === "win32") return { repaired: false, reason: "windows copies its interpreter" }
  const linkPath = path.join(venvPath, "bin", "python3")
  const candidates = [
    config?.executable,
    config?.home ? path.join(config.home, "python3") : undefined,
  ]
  const target = candidates.find(
    (candidate) =>
      typeof candidate === "string" && candidate.length > 0 && fsImpl.existsSync(candidate)
  )
  if (!target) return { repaired: false, reason: "the recorded interpreter is gone" }
  try {
    if (!fsImpl.lstatSync(linkPath).isSymbolicLink()) {
      return { repaired: false, reason: "the venv interpreter is not a link" }
    }
  } catch {
    return { repaired: false, reason: "the venv interpreter is missing" }
  }
  const resolved = fsImpl.realpathSync(target)
  const temporary = `${linkPath}.${process.pid}.repair`
  try {
    fsImpl.rmSync(temporary, { force: true })
    fsImpl.symlinkSync(resolved, temporary)
    // Rename replaces the link atomically; a concurrent reader never sees a gap.
    fsImpl.renameSync(temporary, linkPath)
    return { repaired: true, target: resolved }
  } catch (error) {
    try {
      fsImpl.rmSync(temporary, { force: true })
    } catch {
      // Nothing left to clean up.
    }
    return { repaired: false, reason: error.message }
  }
}

/** Verify pip is usable, bootstrapping it with `ensurepip` when it is absent. */
export async function ensureVenvPip({
  pythonPath,
  runner = defaultRunner,
  env = process.env,
  cwd = process.cwd(),
}) {
  const probe = await runner(pythonPath, ["-I", "-m", "pip", "--version"], { env, cwd })
  if (probe.code === 0) return { available: true, bootstrapped: false }
  const bootstrapped = await runner(pythonPath, ["-I", "-m", "ensurepip", "--upgrade"], {
    env,
    cwd,
  })
  if (bootstrapped.code === 0) return { available: true, bootstrapped: true }
  return {
    available: false,
    bootstrapped: false,
    detail: failureDetail(bootstrapped),
  }
}

export async function ensureBaseEnvironment({
  venvPath = AGENT_VENV,
  pythonCommand = PYTHON_CMD,
  runner = defaultRunner,
  corePackages = CORE_PYTHON_PACKAGES,
  withPip = true,
  logger = () => {},
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const pythonPath = getVenvPython(venvPath)
  let status = "reused"

  if (!fs.existsSync(pythonPath)) {
    const systemInfo = await inspectPython(pythonCommand, { runner, env, cwd })
    assertSupportedPython(systemInfo, pythonCommand)
    const args = ["-I", "-m", "venv", ...(withPip ? [] : ["--without-pip"]), venvPath]
    // Create from the concrete interpreter, never a version-manager wrapper: a
    // later profile upgrade must not change the Python of an existing venv.
    const creator = systemInfo.baseExecutable ?? pythonCommand
    const created = await runner(creator, args, { env, cwd })
    if (created.code !== 0) {
      throw new Error(`Unable to create Python venv at ${venvPath}: ${failureDetail(created)}`)
    }
    status = "created"
    logger(`Created Python venv at ${venvPath}`)
  }

  let info = await inspectPython(pythonPath, { runner, env, cwd })
  assertSupportedPython(info, pythonPath)

  // A reused venv may have outlived its interpreter. Repair the link when the
  // recorded interpreter still exists, otherwise fail with the exact command
  // that recreates it; never delete an environment automatically.
  const config = readVenvConfig(venvPath)
  let drift = detectVenvDrift({ venvPath, info, config, pythonCommand })
  if (drift) {
    const repair = drift.repairable
      ? repairVenvInterpreter({ venvPath, config })
      : { repaired: false, reason: "repair is unsupported on this platform" }
    if (!repair.repaired) {
      const error = new Error(`${drift.message} Recreate it with: ${drift.remedy}`)
      error.code = drift.code
      error.remedy = drift.remedy
      throw error
    }
    logger(`Repointed ${pythonPath} at ${repair.target}`)
    status = "repaired"
    info = await inspectPython(pythonPath, { runner, env, cwd })
    assertSupportedPython(info, pythonPath)
    drift = detectVenvDrift({ venvPath, info, config, pythonCommand })
    if (drift) {
      const error = new Error(`${drift.message} Recreate it with: ${drift.remedy}`)
      error.code = drift.code
      error.remedy = drift.remedy
      throw error
    }
  }

  const installed = []
  const skipped = []

  for (const pkg of corePackages) {
    const imported = await runner(pythonPath, ["-I", "-c", `import ${pkg.importName}`], {
      env,
      cwd,
    })
    if (imported.code === 0) {
      skipped.push(pkg.requirement)
      continue
    }

    if (!withPip) {
      throw new Error(`Unable to install ${pkg.requirement}: pip was disabled for ${venvPath}`)
    }
    const pip = await ensureVenvPip({ pythonPath, runner, env, cwd })
    if (!pip.available) {
      const remedy = venvRemedy(venvPath, config, pythonCommand)
      const error = new Error(
        `Python venv ${venvPath} has no usable pip (${pip.detail}). Recreate it with: ${remedy}`
      )
      error.code = PYTHON_VENV_CODES.PIP_MISSING
      error.remedy = remedy
      throw error
    }
    if (pip.bootstrapped) logger(`Bootstrapped pip in ${venvPath}`)

    logger(`Installing ${pkg.requirement} into ${venvPath}`)
    const result = await runner(pythonPath, ["-I", "-m", "pip", "install", pkg.requirement], {
      env,
      cwd,
    })
    if (result.code !== 0) {
      throw new Error(`Unable to install ${pkg.requirement}: ${failureDetail(result)}`)
    }
    installed.push(pkg.requirement)
  }

  if (status === "reused") logger(`Reused Python venv at ${venvPath}`)
  return { status, venvPath, pythonPath, installed, skipped, info, config }
}

function writeFileIfChanged(filePath, content) {
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === content) return false
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, "utf8")
  return true
}

function baseSitePackages(info) {
  return [...new Set([info.purelib, info.platlib].filter(Boolean))]
}

function overlayContent(sitePackages) {
  return (
    sitePackages
      .map(
        (sitePackage) =>
          `import os, site; os.environ.get("OMAGENTS_PROJECT_ONLY") != "1" and site.addsitedir(${JSON.stringify(sitePackage)})`
      )
      .join("\n") + "\n"
  )
}

export async function ensureProjectEnvironment({
  projectRoot,
  baseVenvPath = AGENT_VENV,
  pythonCommand = PYTHON_CMD,
  runner = defaultRunner,
  corePackages = CORE_PYTHON_PACKAGES,
  withPip = true,
  logger = () => {},
  env = process.env,
  cwd = process.cwd(),
}) {
  const internalEnv = { ...env }
  delete internalEnv.OMAGENTS_PROJECT_ONLY
  const resolvedRoot = path.resolve(projectRoot)
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Project root is not an existing directory: ${resolvedRoot}`)
  }

  const base = await ensureBaseEnvironment({
    venvPath: baseVenvPath,
    pythonCommand,
    runner,
    corePackages,
    withPip,
    logger,
    env: internalEnv,
    cwd,
  })
  const venvPath = getProjectVenvPath(resolvedRoot)
  const pythonPath = getVenvPython(venvPath)
  let status = "reused"

  if (!fs.existsSync(pythonPath)) {
    const args = ["-I", "-m", "venv", ...(withPip ? [] : ["--without-pip"]), venvPath]
    const created = await runner(base.pythonPath, args, { env: internalEnv, cwd })
    if (created.code !== 0) {
      throw new Error(`Unable to create project venv at ${venvPath}: ${failureDetail(created)}`)
    }
    status = "created"
    logger(`Created project venv at ${venvPath}`)
  }

  const inspected = await inspectPython(pythonPath, { runner, env: internalEnv, cwd })
  if (inspected.majorMinor !== base.info.majorMinor) {
    throw new Error(
      `Python version mismatch: base uses ${base.info.majorMinor}, project uses ${inspected.majorMinor}; ` +
        `repair ${venvPath} explicitly before retrying`
    )
  }

  const sitePackages = baseSitePackages(base.info)
  writeFileIfChanged(
    path.join(inspected.purelib, "omagents-base.pth"),
    overlayContent(sitePackages)
  )
  writeFileIfChanged(path.join(venvPath, ".gitignore"), "*\n")
  const metadata = {
    schemaVersion: 1,
    baseVenv: base.venvPath,
    basePython: base.pythonPath,
    pythonMajorMinor: base.info.majorMinor,
    baseSitePackages: sitePackages,
  }
  writeFileIfChanged(
    path.join(venvPath, ".omagents-python.json"),
    `${JSON.stringify(metadata, null, 2)}\n`
  )

  const info = await inspectPython(pythonPath, { runner, env: internalEnv, cwd })
  for (const sitePackage of sitePackages) {
    if (!info.sysPath.includes(sitePackage)) {
      throw new Error(`Project overlay did not add base site-packages: ${sitePackage}`)
    }
  }

  if (status === "reused") logger(`Reused project venv at ${venvPath}`)
  return { status, projectRoot: resolvedRoot, venvPath, pythonPath, base, info }
}

export async function runProjectPip(options) {
  const {
    args,
    env = process.env,
    cwd = process.cwd(),
    runner = defaultRunner,
    ...projectOptions
  } = options
  const project = await ensureProjectEnvironment({ ...projectOptions, runner, env, cwd })
  const result = await runner(project.pythonPath, ["-I", "-m", "pip", ...args], {
    env: { ...env, OMAGENTS_PROJECT_ONLY: "1" },
    cwd,
    stdio: "inherit",
  })
  return { code: result.code, project }
}

export async function runProjectPython(options) {
  const {
    args,
    env = process.env,
    cwd = process.cwd(),
    runner = defaultRunner,
    ...projectOptions
  } = options
  const project = await ensureProjectEnvironment({ ...projectOptions, runner, env, cwd })
  const childEnv = { ...env }
  delete childEnv.OMAGENTS_PROJECT_ONLY
  const result = await runner(project.pythonPath, args, {
    env: childEnv,
    cwd,
    stdio: "inherit",
  })
  return { code: result.code, project }
}
