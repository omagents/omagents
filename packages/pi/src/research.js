import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"

import { platformPath } from "@omagents/core"
import { Type } from "typebox"

const path = platformPath(process.platform)

/**
 * Trusted Deep Research runtime for Pi.
 *
 * A durable profile owner registers runs, seals profile-owned plan bytes,
 * dispatches one immutable action per attempt through the keyed Pi launch, and
 * ingests deterministic completion evidence through the trusted result writer.
 * The model only ever supplies a run identity and dispatch identity; prompts,
 * bindings, and manifests come from Core and the Deep Research skill.
 */
const CREATE_PARAMETERS = Type.Object({
  workspace: Type.String({
    description:
      "Separate child workspace directory inside the current project root. The project root itself, or any directory containing .omagents, is rejected.",
  }),
})

const RUN_PARAMETERS = Type.Object({
  runId: Type.String({ description: "Registered research run identity." }),
})

const DISPATCH_PARAMETERS = Type.Object({
  runId: Type.String({ description: "Registered research run identity." }),
  dispatchId: Type.String({
    description: "Dispatch identity emitted by the Deep Research dispatch action.",
  }),
})

function textResult(text, details = {}, isError = false) {
  return { content: [{ type: "text", text }], details, isError }
}

function sessionIdFrom(ctx, fallback) {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? fallback
  } catch {
    return fallback
  }
}

export function createPiResearch({
  core,
  ensureBoard,
  getSessionId,
  configDir,
  env = process.env,
  engine: injectedEngine,
  scriptsDir,
  clock,
  report = () => {},
} = {}) {
  if (!core || typeof core.createResearchRegistrationStore !== "function") {
    throw new TypeError("createPiResearch requires Core research exports")
  }
  const sessionRoots = new Map()
  let runtimePromise

  function trustedRootFor(ctx, parentSessionId) {
    return ctx?.cwd ?? sessionRoots.get(parentSessionId) ?? process.cwd()
  }

  function invocationFor(board, parentSessionId, trustedRoot) {
    return core.createInvocationContext({
      principal: {
        host: "pi",
        profileId: board.profileId,
        sessionId: parentSessionId,
        kind: "local",
      },
      scope: { host: "pi", profileId: board.profileId, parentSessionId },
      trustedRoot,
    })
  }

  function quoteCommand(value) {
    const text = String(value)
    if (process.platform === "win32") return `"${text.replace(/"/g, '""')}"`
    return `'${text.replace(/'/g, "'\\''")}'`
  }

  function planCommandFor(registration) {
    const scripts =
      scriptsDir ??
      path.join(
        typeof core.getCorePaths === "function"
          ? core.getCorePaths().skillsDir
          : path.dirname(fileURLToPath(import.meta.url)),
        "deep-research",
        "scripts"
      )
    const python = env.OMAGENTS_PI_PYTHON ?? (process.platform === "win32" ? "python" : "python3")
    return [
      quoteCommand(python),
      quoteCommand(path.join(scripts, "deep_research.py")),
      "plan",
      "--query",
      '"<research query>"',
      "--workspace",
      quoteCommand(registration.workspace),
      "--registration",
      quoteCommand(registration.continuationPath),
    ].join(" ")
  }

  function engineFor() {
    if (injectedEngine) return injectedEngine
    if (typeof core.createPythonResearchEngine !== "function") {
      throw new Error("This Core build cannot run trusted Deep Research dispatch")
    }
    const scripts =
      scriptsDir ??
      path.join(
        typeof core.getCorePaths === "function"
          ? core.getCorePaths().skillsDir
          : path.dirname(fileURLToPath(import.meta.url)),
        "deep-research",
        "scripts"
      )
    return core.createPythonResearchEngine({
      python: env.OMAGENTS_PI_PYTHON ?? (process.platform === "win32" ? "python" : "python3"),
      scriptPath: path.join(scripts, "deep_research.py"),
      registrationDir: path.join(configDir, "omagents", "research", "engine"),
      cwd: undefined,
      env: {},
    })
  }

  async function ensureRuntime() {
    if (!runtimePromise) {
      runtimePromise = (async () => {
        const board = await ensureBoard()
        if (board?.durable !== true || board.artifacts === undefined) {
          return { unsupported: "Trusted research requires the durable profile Board" }
        }
        // Registration files are profile-wide, so writing them requires the
        // service-granted single research writer lease. A second process is
        // refused instead of racing this one's registration writes.
        const ownership =
          typeof board.acquireResearchWriter === "function"
            ? await board.acquireResearchWriter()
            : undefined
        if (!ownership) {
          return { unsupported: "Trusted research requires the durable profile Board" }
        }
        const root = path.join(configDir, "omagents", "research")
        const registrations = core.createResearchRegistrationStore({
          root,
          ownership,
          mutationQueue: board.board.mutationQueue,
          clock,
          newRunId: () => `pi-${randomUUID().replace(/-/g, "")}`,
        })
        const engine = engineFor()
        const dispatcher = core.createResearchDispatcher({
          registrations,
          engine,
          board: board.board,
          clock,
        })
        const ingestion = core.createResearchIngestion({
          registrations,
          board: board.board,
          artifacts: board.artifacts,
          engine,
          clock,
          stagingRoot: path.join(root, "staging"),
        })
        return { board, registrations, engine, dispatcher, ingestion, root }
      })()
      runtimePromise.catch(() => {
        runtimePromise = undefined
      })
    }
    return runtimePromise
  }

  function unsupportedResult(reason) {
    return textResult(`Trusted research is unsupported: ${reason}`, { reason }, true)
  }

  async function startNative(
    parentSessionId,
    { attempt, template, launchKey, resultBinding, leaseAttempts, retryGrant }
  ) {
    const runtime = await ensureRuntime()
    if (runtime.unsupported) throw new Error(runtime.unsupported)
    const job = await runtime.board.launchKeyed({
      parentSessionId,
      description: `Research ${attempt.resultBinding.taskIds.join(", ")}`,
      prompt: template.prompts.pi,
      cwd: template.cwd,
      launchKey,
      resultBinding,
      leaseAttempts,
      hostAttemptId: attempt.hostAttemptId,
      agent: template.agent,
      ...(retryGrant === undefined ? {} : { retryGrant }),
      ...(attempt.previousJobId === undefined ? {} : { previousJobId: attempt.previousJobId }),
    })
    if (job?.action === "unsupported") throw new Error(job.reason)
    if (job?.job === undefined) {
      throw new Error("The keyed Pi launch did not return a prepared job")
    }
    return {
      hostAttemptId: job.attemptId ?? attempt.hostAttemptId,
      jobId: job.job.id,
      requestHash: job.requestHash ?? job.job.launch?.requestHash,
    }
  }

  const runtime = {
    /**
     * Terminal hook: ingestion revalidates identity and evidence before writing a
     * typed result. It never changes execution state and never throws into the
     * Board's own settlement path.
     */
    async terminal(job) {
      if (!job?.launch?.launchKey || !job.parentSessionId) return
      try {
        const state = await ensureRuntime()
        if (state.unsupported) return
        const invocation = invocationFor(
          state.board,
          job.parentSessionId,
          trustedRootFor(undefined, job.parentSessionId)
        )
        let found
        try {
          found = await state.registrations.findByJob({ invocation, jobId: job.id })
        } catch {
          return
        }
        if (job.executionState === "completed") {
          await state.ingestion.ingestBoundResult({
            invocation,
            runId: found.registration.runId,
            dispatchId: found.dispatchId,
            jobId: job.id,
          })
          return
        }
        if (["failed", "interrupted", "cancelled"].includes(job.executionState)) {
          // The authoritative Board terminal failure opens the next generation
          // through the real Python lease transaction; the next native start is
          // a fresh host/job identity requested by the parent's research_dispatch.
          await state.dispatcher.reconcileTerminal({
            invocation,
            runId: found.registration.runId,
            dispatchId: found.dispatchId,
          })
        }
      } catch (error) {
        report(
          "ERR_PI_RESEARCH_RECONCILE",
          `Research terminal reconciliation failed: ${error.message}`
        )
      }
    },

    /** Host/test-only accessor; never evaluated during extension construction. */
    getRuntime() {
      return runtimeState()
    },
  }

  function runtimeState() {
    return ensureRuntime().then((state) => {
      if (state.unsupported) throw new Error(state.unsupported)
      return state
    })
  }

  function registerTools(pi) {
    if (typeof pi?.registerTool !== "function") return []
    pi.registerTool({
      name: "research_create_run",
      label: "Create research run",
      description:
        "Register one trusted Deep Research run with a host-generated run identity inside the current project root. Rejects pre-existing or outside-root workspaces.",
      parameters: CREATE_PARAMETERS,
      async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
        const board = await ensureBoard()
        const parentSessionId = sessionIdFrom(ctx, getSessionId())
        if (!parentSessionId) return textResult("No Pi session is initialized.", {}, true)
        const trustedRoot = trustedRootFor(ctx, parentSessionId)
        sessionRoots.set(parentSessionId, trustedRoot)
        const state = await ensureRuntime()
        if (state.unsupported) return unsupportedResult(state.unsupported)
        try {
          if (typeof params.workspace !== "string" || params.workspace.trim() === "") {
            return textResult(
              "A research run requires a separate child workspace; the project root is not a valid default.",
              { code: "ERR_RESEARCH_WORKSPACE_REQUIRED" },
              true
            )
          }
          const registration = await state.registrations.createRun({
            invocation: invocationFor(state.board, parentSessionId, trustedRoot),
            workspace: path.resolve(trustedRoot, params.workspace),
            projectRoot: trustedRoot,
          })
          return textResult(
            `Registered research run ${registration.runId} at ${registration.workspace}. Create the plan with:\n${planCommandFor(registration)}\nThen seal it with research_seal_run.`,
            {
              runId: registration.runId,
              workspace: registration.workspace,
              registrationPath: registration.continuationPath,
              planCommand: planCommandFor(registration),
            }
          )
        } catch (error) {
          return textResult(
            `Research run was not created: ${error.message}`,
            { code: error.code },
            true
          )
        }
      },
    })

    pi.registerTool({
      name: "research_seal_run",
      label: "Seal research run",
      description:
        "Seal the canonical plan bytes for a registered run. The same plan is idempotent; a different reseal is rejected.",
      parameters: RUN_PARAMETERS,
      async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
        const parentSessionId = sessionIdFrom(ctx, getSessionId())
        if (!parentSessionId) return textResult("No Pi session is initialized.", {}, true)
        const state = await ensureRuntime()
        if (state.unsupported) return unsupportedResult(state.unsupported)
        try {
          const sealed = await state.registrations.sealRun({
            invocation: invocationFor(
              state.board,
              parentSessionId,
              trustedRootFor(ctx, parentSessionId)
            ),
            runId: params.runId,
          })
          return textResult(`Sealed research run ${params.runId} (${sealed.planSha256}).`, {
            runId: params.runId,
            planSha256: sealed.planSha256,
            sealedPath: sealed.sealedPath,
            reused: sealed.reused,
          })
        } catch (error) {
          return textResult(
            `Research run was not sealed: ${error.message}`,
            { code: error.code },
            true
          )
        }
      },
    })

    pi.registerTool({
      name: "research_dispatch",
      label: "Dispatch research",
      description:
        "Dispatch one immutable Deep Research action with a keyed background Pi child. The same attempt reuses its original job; only an authoritative terminal requeue opens a new generation.",
      parameters: DISPATCH_PARAMETERS,
      async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
        const parentSessionId = sessionIdFrom(ctx, getSessionId())
        if (!parentSessionId) return textResult("No Pi session is initialized.", {}, true)
        const state = await ensureRuntime()
        if (state.unsupported) return unsupportedResult(state.unsupported)
        const trustedRoot = trustedRootFor(ctx, parentSessionId)
        sessionRoots.set(parentSessionId, trustedRoot)
        try {
          const action = await state.dispatcher.dispatchToNative({
            invocation: invocationFor(state.board, parentSessionId, trustedRoot),
            runId: params.runId,
            dispatchId: params.dispatchId,
            startNative: (payload) => startNative(parentSessionId, payload),
          })
          if (action.action === "reconcile") {
            return textResult(
              `Dispatch ${params.dispatchId} requires reconciliation: its native effects are unknown and it will not be restarted.`,
              {
                action: action.action,
                dispatchId: params.dispatchId,
                effects: action.effects,
              },
              true
            )
          }
          return textResult(
            `Dispatch ${params.dispatchId} attempt ${action.leaseGeneration} is ${action.attempt?.admission ?? "started"} on job ${action.jobId ?? action.attempt?.jobId ?? "unknown"}. Track it with parallel_status and do not redispatch it.`,
            {
              action: action.action,
              dispatchId: params.dispatchId,
              leaseGeneration: action.leaseGeneration,
              launchKey: action.launchKey,
              jobId: action.jobId ?? action.attempt?.jobId,
            }
          )
        } catch (error) {
          return textResult(
            `Research dispatch failed: ${error.message}`,
            { code: error.code },
            true
          )
        }
      },
    })

    pi.registerTool({
      name: "research_status",
      label: "Research status",
      description:
        "Read one authorized research run registration and its dispatch attempt states. This never starts or restarts a native job.",
      parameters: RUN_PARAMETERS,
      async execute(toolCallId, params = {}, signal, onUpdate, ctx) {
        const parentSessionId = sessionIdFrom(ctx, getSessionId())
        if (!parentSessionId) return textResult("No Pi session is initialized.", {}, true)
        const state = await ensureRuntime()
        if (state.unsupported) return unsupportedResult(state.unsupported)
        try {
          const registration = await state.registrations.getRun({
            invocation: invocationFor(
              state.board,
              parentSessionId,
              trustedRootFor(ctx, parentSessionId)
            ),
            runId: params.runId,
          })
          const dispatches = Object.entries(registration.dispatches ?? {}).map(
            ([dispatchId, dispatch]) => ({
              dispatchId,
              currentGeneration: dispatch.currentGeneration,
              attempts: Object.values(dispatch.generations ?? {}).map((attempt) => ({
                leaseGeneration: attempt.leaseGeneration,
                admission: attempt.admission,
                jobId: attempt.jobId ?? null,
                launchKey: attempt.launchKey,
              })),
            })
          )
          return textResult(
            JSON.stringify(
              {
                runId: registration.runId,
                workspace: registration.workspace,
                sealed: registration.seal !== undefined,
                dispatches,
              },
              null,
              2
            ),
            { runId: registration.runId, dispatches }
          )
        } catch (error) {
          return textResult(
            `Research run was not found: ${error.message}`,
            { code: error.code },
            true
          )
        }
      },
    })

    return ["research_create_run", "research_seal_run", "research_dispatch", "research_status"]
  }

  return { ...runtime, registerTools }
}
