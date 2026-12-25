export const USING_SUPERPOWERS_DESCRIPTION =
  "Use only when the user explicitly requests the routing policy or asks to diagnose skill selection; otherwise load the specific matching skill."

export const SKILL_ROUTING_POLICY = `Use only the host's native skill-loading mechanism and its live catalog. Explicit user instructions and explicit native skill invocations take precedence over this guidance, including an explicit user request to skip skills or workflows.

Act directly on clear, bounded tasks when no skill clearly applies. When the live catalog has clear matches, load the minimal set rather than loading skills speculatively. Load capability skills immediately before the action they support. Use process skills only for the current phase, with one primary process workflow per phase; sequential handoffs are allowed when phases change.

Execute approved plans and multi-step tasks continuously: load the matching plan-execution skill before task 1, and after finishing a task, commit, or phase continue with the next step in the same run rather than ending with a progress summary or asking whether to continue. Stop only when the work is complete, the user must decide, or an irreversible, destructive, security-sensitive, or externally visible action needs approval.

Re-evaluate the live catalog after new evidence or scope changes and before claiming completion. After compaction, resume the same workflow or run at its current phase rather than restarting or replacing it.

When a capability skill names a tool for the requested file type or operation, prefer that tool over an ad-hoc library script. Explicit user tool choices and documented project pipelines remain valid; otherwise, before falling back, verify that the installed capability cannot perform the operation and state the concrete reason.`
