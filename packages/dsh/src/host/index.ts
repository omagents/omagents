import type { Context } from "@deepseek-ai/cordis"

import { createDshRuntime, registerDshAdmissionGuard, type DshRuntime } from "./runtime.js"
import { registerDshCommands } from "./register-commands.js"
import { registerDshContext } from "./register-context.js"
import { registerDshLsp } from "./register-lsp.js"
import { registerDshMcp } from "./register-mcp.js"
import { provisionDshPython } from "./register-python.js"
import { registerDshSkills } from "./register-skills.js"
import { registerDshTools } from "./register-tools.js"
import { authorizeRemoteScope } from "./remote-access.js"
import { OmAgentsRemote } from "./remote-service.js"
import { createSubagentTracker } from "./subagent-tracker.js"

export { createDshRuntime, registerDshAdmissionGuard } from "./runtime.js"
export type { DshRuntime } from "./runtime.js"
export { registerDshCommands } from "./register-commands.js"
export { registerDshContext } from "./register-context.js"
export { registerDshLsp } from "./register-lsp.js"
export type { DshLspOptions } from "./register-lsp.js"
export { registerDshMcp } from "./register-mcp.js"
export { provisionDshPython } from "./register-python.js"
export { registerDshSkills } from "./register-skills.js"
export { registerDshTools } from "./register-tools.js"
export { authorizeRemoteScope } from "./remote-access.js"
export type { AuthorizeScope } from "./remote-access.js"
export { OmAgentsRemote } from "./remote-service.js"
export type { OmAgentsRemoteOptions } from "./remote-service.js"
export type { HealthDto, JobDto, JobScope, JobWatchFrame } from "./remote-types.js"
export { createSubagentTracker } from "./subagent-tracker.js"
export type { DshSubagentTracker } from "./subagent-tracker.js"
export type {
  DshCapability,
  DshHealth,
  HealthDiagnostic,
  HealthRecord,
  HealthStatus,
} from "./health.js"

declare module "@deepseek-ai/cordis" {
  interface Context {
    omagents?: DshRuntime
    omagentsRemote?: OmAgentsRemote
  }
}

export const name = "omagents"
export const inject = ["loader"]

export async function apply(ctx: Context): Promise<void> {
  const runtime = await createDshRuntime(ctx)
  // Native subagent admission is refused while an unsupported newer snapshot
  // owns the profile Board.
  const disposeAdmission = registerDshAdmissionGuard(ctx, runtime)
  const python = provisionDshPython(ctx, runtime.health)
  const disposeSkills = registerDshSkills(ctx, runtime.health, { ensurePython: python.ensure })
  const disposeMcp = registerDshMcp(ctx, process.env, runtime.health)
  const tracker = createSubagentTracker(ctx, runtime.board, runtime.health)
  new OmAgentsRemote(ctx, {
    board: runtime.board,
    tracker,
    health: runtime.health,
    authorizeScope: authorizeRemoteScope,
    profileId: runtime.profileId,
  })
  const disposeTools = registerDshTools(
    ctx,
    runtime.board,
    tracker,
    runtime.health,
    runtime.artifacts
  )
  // The shared LSP tool is conditional on a resolvable server for the host
  // workspace; it never blocks startup and its failures stay in tools health.
  const disposeLsp = registerDshLsp(ctx, runtime.health)
  const disposeCommands = registerDshCommands(ctx, runtime.board, runtime.health)
  const disposeContext = registerDshContext(ctx, runtime.board, runtime.health)
  ctx.effect(
    () => async () => {
      disposeAdmission()
      disposeContext()
      disposeCommands()
      disposeLsp()
      disposeTools()
      tracker.dispose()
      disposeSkills()
      // Start closing the Board synchronously; Loader removal may call the
      // effect disposer twice without awaiting its first in-flight settlement.
      const runtimeDisposal = runtime.dispose()
      await disposeMcp()
      await runtimeDisposal
    },
    "omagents capabilities and runtime"
  )
  ctx.provide("omagents", runtime)
}
