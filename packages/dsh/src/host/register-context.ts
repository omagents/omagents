import type { Context } from "@deepseek-ai/cordis"
import type { AssembleContext } from "@deepseek-ai/dsh-system-prompt"

import {
  appendDshCapabilityDiagnostic,
  setDshCapabilityDiagnostics,
  type DshHealth,
} from "./health.js"
import {
  buildDshStatePreservationContext,
  buildDshTopLevelInstructions,
  DSH_JOB_BOARD_CONTEXT_NAME,
  DSH_PARALLEL_SECTION_NAME,
  DSH_STATE_PRESERVATION_NOTE,
  matchCommittedOutcomeIds,
} from "./prompt.js"
import type { DshJobBoard } from "./runtime.js"

const CONTEXT_ASSEMBLY_ERROR = "ERR_DSH_CONTEXT_ASSEMBLY"
const CONTEXT_COMMIT_ERROR = "ERR_DSH_CONTEXT_COMMIT"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Register native instructions and required runtime state outside compactable message history. */
export function registerDshContext(
  ctx: Context,
  board: DshJobBoard,
  health?: DshHealth
): () => void {
  if (health) setDshCapabilityDiagnostics(health, "context", [])
  const disposers: Array<() => void> = []
  let capabilityFiber: ReturnType<Context["inject"]> | undefined
  let activeCleanup: (() => void) | undefined
  let disposed = false

  const report = (code: string, message: string) => {
    if (health) appendDshCapabilityDiagnostic(health, "context", { code, message })
  }
  const reportAssemblyFailure = (error: unknown) => {
    if (!health) return
    setDshCapabilityDiagnostics(health, "context", [
      ...health.context.diagnostics.filter(
        (diagnostic) => diagnostic.code !== CONTEXT_ASSEMBLY_ERROR
      ),
      {
        code: CONTEXT_ASSEMBLY_ERROR,
        message: `Unable to project the DSH Job Board into model context: ${errorMessage(error)}`,
      },
    ])
  }
  const clearAssemblyFailure = () => {
    if (!health) return
    const remaining = health.context.diagnostics.filter(
      (diagnostic) => diagnostic.code !== CONTEXT_ASSEMBLY_ERROR
    )
    if (remaining.length !== health.context.diagnostics.length) {
      setDshCapabilityDiagnostics(health, "context", remaining)
    }
  }
  const reportCommitFailure = (error: unknown) => {
    if (!health) return
    setDshCapabilityDiagnostics(health, "context", [
      ...health.context.diagnostics.filter(
        (diagnostic) => diagnostic.code !== CONTEXT_COMMIT_ERROR
      ),
      {
        code: CONTEXT_COMMIT_ERROR,
        message: `Unable to confirm the committed DSH Job Board snapshot: ${errorMessage(error)}`,
      },
    ])
  }
  const clearCommitFailure = () => {
    if (!health) return
    const remaining = health.context.diagnostics.filter(
      (diagnostic) => diagnostic.code !== CONTEXT_COMMIT_ERROR
    )
    if (remaining.length !== health.context.diagnostics.length) {
      setDshCapabilityDiagnostics(health, "context", remaining)
    }
  }

  const cleanup = () => {
    if (activeCleanup === cleanup) activeCleanup = undefined
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch (error) {
        report(
          "ERR_DSH_CONTEXT_DISPOSAL",
          `Unable to unregister DSH model context: ${errorMessage(error)}`
        )
      }
    }
  }

  const activate = (inner: Context): (() => void) => {
    if (disposed) return cleanup
    if (activeCleanup) return activeCleanup
    activeCleanup = cleanup
    if (health) setDshCapabilityDiagnostics(health, "context", [])

    const systemPrompt =
      typeof inner.get === "function"
        ? inner.get("systemPrompt")
        : Reflect.get(inner, "systemPrompt")
    if (typeof systemPrompt?.section !== "function" || !systemPrompt.context) {
      report(
        "ERR_DSH_CONTEXT_UNAVAILABLE",
        "Unable to initialize DSH model context: the systemPrompt registry is unavailable"
      )
      return cleanup
    }

    try {
      disposers.push(
        systemPrompt.section({
          name: DSH_PARALLEL_SECTION_NAME,
          order: systemPrompt.getSectionOrder("TOOL_SUBAGENT") + 1,
          text: (assembly: AssembleContext) => {
            const header = (
              assembly as AssembleContext & {
                agent?: { readonly session: { readonly header: { readonly origin?: string } } }
              }
            ).agent?.session.header
            return buildDshTopLevelInstructions(header?.origin === "subagent")
          },
          interpolate: false,
        })
      )
    } catch (error) {
      report(
        "ERR_DSH_CONTEXT_REGISTRATION",
        `Unable to register DSH parallel instructions: ${errorMessage(error)}`
      )
    }

    try {
      disposers.push(
        systemPrompt.context({
          name: DSH_JOB_BOARD_CONTEXT_NAME,
          order: systemPrompt.getContextOrder("SUBAGENT_DELEGATION") + 1,
          required: true,
          interpolate: false,
          text: (assembly: AssembleContext) => {
            try {
              const agent = (
                assembly as AssembleContext & {
                  agent?: { readonly session: { readonly id: string } }
                }
              ).agent
              const text = buildDshStatePreservationContext(board, agent?.session.id)
              clearAssemblyFailure()
              return text
            } catch (error) {
              reportAssemblyFailure(error)
              // A Board projection problem must never reject a model request.
              return DSH_STATE_PRESERVATION_NOTE
            }
          },
        })
      )
    } catch (error) {
      report(
        "ERR_DSH_CONTEXT_REGISTRATION",
        `Unable to register DSH Job Board context: ${errorMessage(error)}`
      )
    }

    try {
      disposers.push(
        inner.on("session/event", (session, event) => {
          if (event?.type !== "user/message") return
          const data = event.data as {
            source?: {
              kind?: string
              form?: string
              sections?: Array<{ name?: string; text?: unknown }>
            }
          }
          if (data?.source?.kind !== "runtime-context" || data.source.form !== "snapshot") return
          const section = data.source.sections?.find(
            (entry) => entry?.name === DSH_JOB_BOARD_CONTEXT_NAME && typeof entry.text === "string"
          )
          if (!section) return
          try {
            const ids = matchCommittedOutcomeIds(board, session.id, section.text as string)
            if (ids.length > 0) board.markInjected(ids)
            clearCommitFailure()
          } catch (error) {
            reportCommitFailure(error)
          }
        })
      )
    } catch (error) {
      report(
        "ERR_DSH_CONTEXT_REGISTRATION",
        `Unable to observe committed DSH runtime snapshots: ${errorMessage(error)}`
      )
    }

    try {
      disposers.push(
        inner.on("agent/turn-stopping", ({ agent }) => {
          try {
            board.acknowledgeInjected(agent.session.id)
          } catch (error) {
            report(
              "ERR_DSH_CONTEXT_ACKNOWLEDGEMENT",
              `Unable to acknowledge DSH parent outcomes: ${errorMessage(error)}`
            )
          }
        })
      )
    } catch (error) {
      report(
        "ERR_DSH_CONTEXT_REGISTRATION",
        `Unable to observe DSH parent turn completion: ${errorMessage(error)}`
      )
    }
    return cleanup
  }

  try {
    if (
      typeof ctx.inject === "function" &&
      typeof ctx.get === "function" &&
      !ctx.get("systemPrompt")
    ) {
      capabilityFiber = ctx.inject(["systemPrompt"], activate)
    } else {
      activate(ctx)
    }
  } catch (error) {
    report(
      "ERR_DSH_CONTEXT_UNAVAILABLE",
      `Unable to subscribe to DSH systemPrompt availability: ${errorMessage(error)}`
    )
  }

  return () => {
    if (disposed) return
    disposed = true
    activeCleanup?.()
    try {
      const capabilityDisposal = capabilityFiber?.dispose()
      if (capabilityDisposal) {
        void capabilityDisposal.catch((error) => {
          report(
            "ERR_DSH_CONTEXT_DISPOSAL",
            `Unable to dispose DSH systemPrompt availability: ${errorMessage(error)}`
          )
        })
      }
    } catch (error) {
      report(
        "ERR_DSH_CONTEXT_DISPOSAL",
        `Unable to dispose DSH systemPrompt availability: ${errorMessage(error)}`
      )
    }
  }
}
