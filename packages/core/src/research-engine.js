import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { dirname, join } from "node:path"
import { resolveRegisteredLayout } from "./research-registration.js"

/**
 * Trusted research executor bridge.
 *
 * The Deep Research skill stays authoritative for plan rendering, evidence
 * validation, and deterministic completion rebuilds. This adapter only forwards
 * profile-owned paths and identities to its CLI and parses canonical JSON back;
 * it never lets a model argument supply a prompt, binding, or manifest.
 */
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

export function createPythonResearchEngine({
  python,
  scriptPath,
  env = {},
  cwd,
  run,
  timeoutMs = 120_000,
  registrationDir,
  maxBuffer = 32 * 1024 * 1024,
} = {}) {
  if (!isNonEmptyString(python)) throw new TypeError("a research engine requires a python command")
  if (!isNonEmptyString(scriptPath)) throw new TypeError("a research engine requires the CLI path")
  const executor =
    run ??
    ((args, options) =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(python, [scriptPath, ...args], {
          cwd: options.cwd,
          env: { ...process.env, ...env, PYTHONIOENCODING: "utf-8" },
        })
        let stdout = ""
        let stderr = ""
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          child.kill("SIGKILL")
          rejectPromise(new Error("Deep Research command timed out"))
        }, timeoutMs)
        child.stdout.setEncoding("utf8")
        child.stderr.setEncoding("utf8")
        child.stdout.on("data", (chunk) => {
          stdout += chunk
          if (stdout.length > maxBuffer) {
            child.kill("SIGKILL")
          }
        })
        child.stderr.on("data", (chunk) => {
          stderr += chunk
        })
        child.on("error", (error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          rejectPromise(error)
        })
        child.on("close", (code) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolvePromise({ stdout, stderr, code })
        })
        child.stdin.on("error", () => {})
        child.stdin.end(options.input ?? "")
      }))

  async function execute(args, options = {}) {
    const result = await executor(args, { cwd: options.cwd ?? cwd, input: options.input })
    if (result.code !== undefined && result.code !== 0) {
      const error = new Error(
        `Deep Research command failed (${result.code}): ${(result.stderr ?? "").trim()}`
      )
      error.code = "ERR_RESEARCH_ENGINE"
      throw error
    }
    try {
      return JSON.parse(result.stdout)
    } catch (error) {
      const failure = new Error(
        `Deep Research command returned invalid JSON: ${(result.stdout ?? "").slice(0, 400)}`
      )
      failure.code = "ERR_RESEARCH_ENGINE"
      failure.cause = error
      throw failure
    }
  }

  async function registrationArgument(registration) {
    if (isNonEmptyString(registration.continuationPath)) {
      return registration.continuationPath
    }
    if (!isNonEmptyString(registrationDir)) {
      throw new TypeError("a research engine requires a profile-owned registration directory")
    }
    await fs.mkdir(registrationDir, { recursive: true })
    const target = join(registrationDir, `registration-${randomUUID()}.json`)
    const layout = resolveRegisteredLayout(registration)
    await fs.writeFile(
      target,
      `${JSON.stringify(
        {
          runId: layout.runId,
          workspace: layout.workspace,
          projectRoot: layout.projectRoot,
          legacy: layout.legacy,
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    )
    return target
  }

  function baseArguments(registration, registrationPath) {
    return [
      "--workspace",
      resolveRegisteredLayout(registration).workspace,
      "--registration",
      registrationPath,
    ]
  }

  return {
    async describeDispatch({ registration, dispatchId, leaseGeneration = 1, sealedPlanBytes }) {
      if (sealedPlanBytes === undefined) {
        throw new TypeError("describeDispatch requires the already-verified sealed plan bytes")
      }
      const registrationPath = await registrationArgument(registration)
      return execute(
        [
          "dispatch-action",
          ...baseArguments(registration, registrationPath),
          "--dispatch-id",
          dispatchId,
          "--plan-stdin",
          "--lease-generation",
          String(leaseGeneration),
        ],
        {
          cwd: resolveRegisteredLayout(registration).projectRoot,
          input: sealedPlanBytes,
        }
      ).then((action) => ({
        template: action.template,
        templateDigest: action.action_digest,
        actionDigest: action.action_digest,
        leaseDigest: action.lease_digest,
        leaseAttempts: action.lease_attempts,
      }))
    },

    async prepareAttempt({ registration, dispatchId, hostAttemptId, leaseGeneration = 1 }) {
      const registrationPath = await registrationArgument(registration)
      return execute(
        [
          "dispatch-prepare",
          ...baseArguments(registration, registrationPath),
          "--dispatch-id",
          dispatchId,
          "--host-attempt-id",
          hostAttemptId,
          "--lease-generation",
          String(leaseGeneration),
        ],
        { cwd: resolveRegisteredLayout(registration).projectRoot }
      )
    },

    async markStarting({ registration, dispatchId, hostAttemptId, leaseGeneration = 1 }) {
      const registrationPath = await registrationArgument(registration)
      return execute(
        [
          "dispatch-starting",
          ...baseArguments(registration, registrationPath),
          "--dispatch-id",
          dispatchId,
          "--host-attempt-id",
          hostAttemptId,
          "--lease-generation",
          String(leaseGeneration),
        ],
        { cwd: resolveRegisteredLayout(registration).projectRoot }
      )
    },

    async requeueAttempt({
      registration,
      dispatchId,
      leaseGeneration,
      hostAttemptId,
      leaseAttempts,
      outcome,
      reason,
    }) {
      const registrationPath = await registrationArgument(registration)
      const requeued = await execute(
        [
          "dispatch-requeue",
          ...baseArguments(registration, registrationPath),
          "--dispatch-id",
          dispatchId,
          "--outcome",
          outcome,
          "--reason",
          reason,
          "--host-attempt-id",
          hostAttemptId,
        ],
        { cwd: resolveRegisteredLayout(registration).projectRoot }
      )
      return {
        leaseGeneration: requeued.lease_generation,
        taskIds: requeued.task_ids ?? [],
        leaseAttempts: requeued.lease_attempts ?? {},
        requeuedTaskIds: requeued.requeued_task_ids ?? [],
      }
    },

    async bindAttempt({ registration, dispatchId, hostAttemptId, jobId, leaseAttempts }) {
      const taskId = Object.keys(leaseAttempts ?? {})[0]
      if (!isNonEmptyString(taskId)) {
        throw new TypeError("a research binding requires at least one leased task")
      }
      const registrationPath = await registrationArgument(registration)
      return execute(
        [
          "bind",
          taskId,
          ...baseArguments(registration, registrationPath),
          "--dispatch-id",
          dispatchId,
          "--job-id",
          jobId,
          "--host-attempt-id",
          hostAttemptId,
        ],
        { cwd: resolveRegisteredLayout(registration).projectRoot }
      )
    },

    async reconcileAttempt({ registration, dispatchId }) {
      // Reconcile is a read-only host decision: the Python side never restarts.
      return { state: "reconcile", dispatchId }
    },

    async exportCompletion({ registration, dispatchId, stagingDir, sealedPlanBytes }) {
      if (sealedPlanBytes === undefined) {
        throw new TypeError("exportCompletion requires the already-verified sealed plan bytes")
      }
      const registrationPath = await registrationArgument(registration)
      const exported = await execute(
        [
          "export-completion",
          ...baseArguments(registration, registrationPath),
          "--dispatch-id",
          dispatchId,
          "--plan-stdin",
          "--staging-dir",
          stagingDir,
        ],
        {
          cwd: resolveRegisteredLayout(registration).projectRoot,
          input: sealedPlanBytes,
        }
      )
      if (!isObject(exported.manifest) || !isObject(exported.staging)) {
        throw new TypeError("Deep Research completion export returned an invalid payload")
      }
      return { manifest: exported.manifest, files: exported.staging.files }
    },
  }
}

export function researchEnginePaths({ scriptsDir }) {
  if (!isNonEmptyString(scriptsDir)) {
    throw new TypeError("researchEnginePaths requires the deep-research scripts directory")
  }
  return { scriptPath: join(scriptsDir, "deep_research.py"), scriptsDir: dirname(scriptsDir) }
}
