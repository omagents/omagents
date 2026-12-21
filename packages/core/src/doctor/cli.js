import { repairDoctor, runDoctor } from "./engine.js"
import { sanitizePublicText } from "../public-error.js"

export const DOCTOR_CLI_USAGE =
  "Options: --json --deep --online --subagents --timeout-ms <ms> --repair --yes --help --version"

function valueFor(argv, index, option) {
  const argument = argv[index]
  const prefix = `${option}=`
  if (argument.startsWith(prefix)) return { value: argument.slice(prefix.length), consumed: 0 }
  if (argument === option && index + 1 < argv.length && !argv[index + 1].startsWith("--")) {
    return { value: argv[index + 1], consumed: 1 }
  }
  throw new TypeError(`${option} requires a value`)
}

export function parseDoctorArgs(argv, { allowRuntimeHealth = false } = {}) {
  const options = {
    json: true,
    deep: false,
    online: false,
    subagents: false,
    repair: false,
    confirm: false,
    help: false,
    version: false,
    timeoutMs: 5000,
    runtimeHealthPath: null,
  }
  const unknown = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--help") options.help = true
    else if (argument === "--version") options.version = true
    else if (argument === "--json") options.json = true
    else if (argument === "--deep") options.deep = true
    else if (argument === "--online") options.online = true
    else if (argument === "--subagents") options.subagents = true
    else if (argument === "--repair") options.repair = true
    else if (argument === "--yes") options.confirm = true
    else if (argument === "--timeout-ms" || argument.startsWith("--timeout-ms=")) {
      const { value, consumed } = valueFor(argv, index, "--timeout-ms")
      options.timeoutMs = Number(value)
      index += consumed
    } else if (
      allowRuntimeHealth &&
      (argument === "--runtime-health" || argument.startsWith("--runtime-health="))
    ) {
      const { value, consumed } = valueFor(argv, index, "--runtime-health")
      options.runtimeHealthPath = value
      index += consumed
    } else unknown.push(argument)
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new TypeError("--timeout-ms must be a positive integer")
  }
  if (options.confirm && !options.repair) throw new TypeError("--yes is valid only with --repair")
  if (unknown.length) throw new TypeError(`Unknown or unexpected arguments: ${unknown.join(" ")}`)
  return options
}

export function doctorHelp(executable, { allowRuntimeHealth = false } = {}) {
  return `Usage: ${executable} [options]\n\nRead-only, offline OmAgents diagnosis by default.\n\n${DOCTOR_CLI_USAGE}${allowRuntimeHealth ? " --runtime-health <path>" : ""}\n\n--deep performs only bounded MCP initialize/tools/list probes. Online and end-to-end\nsubagent probes have independent opt-ins. --repair invokes only an explicitly\nregistered native repair and requires --yes; diagnosis never repairs Python environments.`
}

export async function runDoctorCli({
  argv = [],
  createAdapter,
  packageVersion,
  executable = "omagents-doctor",
  allowRuntimeHealth = false,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  handleSignals = true,
} = {}) {
  let options
  try {
    options = parseDoctorArgs(argv, { allowRuntimeHealth })
  } catch (error) {
    stderr(`[omagents] ${sanitizePublicText(error.message)}\n`)
    return 1
  }
  if (options.help) {
    stdout(`${doctorHelp(executable, { allowRuntimeHealth })}\n`)
    return 0
  }
  if (options.version) {
    stdout(`${packageVersion}\n`)
    return 0
  }
  if (typeof createAdapter !== "function") {
    stderr("[omagents] Doctor CLI requires a native adapter factory\n")
    return 1
  }

  const controller = new AbortController()
  const cancel = () => controller.abort(new Error("Doctor CLI interrupted"))
  if (handleSignals) {
    process.on("SIGINT", cancel)
    process.on("SIGTERM", cancel)
  }
  try {
    const adapter = await createAdapter(options)
    const report = options.repair
      ? await repairDoctor(adapter, {
          confirm: options.confirm,
          signal: controller.signal,
          timeoutMs: options.timeoutMs,
        })
      : await runDoctor(adapter, {
          deep: options.deep,
          online: options.online,
          subagents: options.subagents,
          signal: controller.signal,
          timeoutMs: options.timeoutMs,
        })
    stdout(`${JSON.stringify(report, null, 2)}\n`)
    if (controller.signal.aborted) return 130
    return report.checks.some((check) => check.status === "fail") || report.diagnostics.length > 0
      ? 2
      : 0
  } catch (error) {
    stderr(`[omagents] ${sanitizePublicText(error?.message ?? String(error))}\n`)
    return 1
  } finally {
    if (handleSignals) {
      process.removeListener("SIGINT", cancel)
      process.removeListener("SIGTERM", cancel)
    }
  }
}
