---
name: parallel-execution
description: "The orchestrator automatically parallelizes independent work with OmAgents background Pi subagents and tracks their outcomes on the Job Board."
---

# Parallel Execution

The orchestrator decomposes work into independent subtasks when parallel execution is beneficial.

## How It Works

1. **Decompose** the request into independent subtasks.
2. **Launch** each lane with the OmAgents `subagent` tool: `subagent({ description, prompt, cwd? })`.
3. **Continue** other work immediately. The tool returns a Job Board ID; it never blocks until the child finishes.
4. **Synthesize** the results after the required lanes settle.

Each `subagent` call starts a real background `pi` child session in JSON print mode. Pi has no native subagent lifecycle of its own, so OmAgents owns the process, the Job Board record, completion delivery, cancellation, and recovery. `subagent` is always background here: there is no launch-mode argument and no other host's background-task tool to call.

## Checking Status

Use `parallel_status` for the authoritative, complete read of every retained job: running, cancelling, and terminal states with the result or error summary. Previews and Board text do not replace it.

- `completed`: the child exited normally with a final assistant response.
- `failed`: non-zero exit, spawn error, aborted stop reason, the per-child task timeout, or no final assistant response.
- `cancelled`: cancellation was requested and the child actually exited afterwards.
- `interrupted`: the parent restarted while the child was running; no success is inferred.

## Cancelling Tasks

Use `cancel_task` with a job ID or alias. Acceptance enters `cancelling`; only the child's exit confirms `cancelled`.

OmAgents sends `SIGTERM`, escalates to `SIGKILL` after five seconds, and keeps the record in `cancelling` until then. A repeated cancellation returns the current record without sending a second signal. Terminal and unknown IDs return their current state instead of inventing a new outcome.

## Completion Notices

New terminal outcomes are injected into the next provider request as one complete block with the identifying line and the result or error. That block is marked `injected` exactly once.

Pi has no equivalent of a final-request acknowledgement boundary, so the adapter never marks an outcome `acknowledged` and never claims that the model read it. Read `parallel_status` before summarizing or acting on results.

## Human View

`/ps` prints the calling session's Board directly to the terminal. It does not create a model prompt and does not acknowledge outcomes.

## Tips

- Keep write scopes independent between concurrent lanes.
- For dependent work, launch the first lane and pass its result into the next prompt.
- Do not poll; terminal outcomes arrive as injected notices and through `parallel_status`.
- A child runs with `OMAGENTS_PI_ROLE=subagent`; it keeps skills, MCP, and Python but does not start a nested Board.
- Preserve unfinished or unreadable work as interrupted rather than claiming it completed successfully.