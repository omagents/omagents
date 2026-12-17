import { homedir } from "node:os"
import { join } from "node:path"

import type { Context } from "@deepseek-ai/cordis"
import { CORE_PYTHON_PACKAGES, ensureBaseEnvironment } from "@omagents/core"

import {
  appendDshCapabilityDiagnostic,
  setDshCapabilityDiagnostics,
  type DshHealth,
} from "./health.js"

export interface DshPythonEnvironment {
  ensureBaseEnvironment: typeof ensureBaseEnvironment
}

/** Idempotent, first-use provisioning handle shared by Python-dependent capabilities. */
export interface DshPythonProvisioner {
  ensure(): Promise<void>
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Internal provisioning seam; production uses Core, tests inject an isolated implementation. */
    omagentsPython?: DshPythonEnvironment
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Defer Core base provisioning until a Python-dependent skill is first used.
 * Successful provisioning is memoized; failures leave Python health degraded
 * and allow a later request to retry without rejecting the skill lookup.
 */
export function provisionDshPython(ctx: Context, health: DshHealth): DshPythonProvisioner {
  let active = false
  let provisioned = false
  let inFlight: Promise<void> | undefined

  const run = async (): Promise<void> => {
    const provisionBase = ctx.get("omagentsPython")?.ensureBaseEnvironment ?? ensureBaseEnvironment
    const venvPath = join(homedir(), ".venvs", "omagents")
    const env = { ...process.env }
    try {
      await provisionBase({
        venvPath,
        corePackages: CORE_PYTHON_PACKAGES,
        env,
      })
      if (!active) return
      provisioned = true
      setDshCapabilityDiagnostics(health, "python", [])
    } catch (error) {
      if (!active) return
      appendDshCapabilityDiagnostic(health, "python", {
        code: "ERR_DSH_PYTHON_PROVISIONING",
        message:
          `Unable to provision the OmAgents Python base at ${venvPath}: ${errorMessage(error)}. ` +
          "Python 3.11+ is required; install it and restart DSH. Project overlays remain on demand.",
      })
    }
  }

  const ensure = (): Promise<void> => {
    if (!active || provisioned) return Promise.resolve()
    if (!inFlight) {
      inFlight = run().finally(() => {
        inFlight = undefined
      })
    }
    return inFlight
  }

  ctx.effect(() => {
    active = true
    setDshCapabilityDiagnostics(health, "python", [])
    return () => {
      active = false
    }
  }, "omagents python provisioning")

  return { ensure }
}
