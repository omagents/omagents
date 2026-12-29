import assert from "node:assert/strict"
import { test } from "node:test"

import {
  createPiGoal,
  GOAL_BLOCKED_MARKER,
  GOAL_CANCELLED_MARKER,
  GOAL_COMPLETE_MARKER,
} from "../src/goal.js"

function makeCtx(id = "p1") {
  return { sessionManager: { getSessionId: () => id } }
}

function makeGoal({ maxContinuations = 64, activeJobs = new Set() } = {}) {
  const sentMessages = []
  const notices = []
  const goal = createPiGoal({
    pi: { sendMessage: (message, options) => sentMessages.push({ message, options }) },
    currentSessionId: (ctx) => ctx.sessionManager.getSessionId(),
    hasActiveJobs: () => activeJobs.size > 0,
    maxContinuations,
    notify: (_ctx, text, level) => notices.push([text, level]),
  })
  async function start(task, ctx) {
    const result = await goal.command(task, ctx)
    goal.beforeAgentStart({ messageType: "custom", message: sentMessages.at(-1).message }, ctx)
    return result
  }

  return { goal, sentMessages, notices, start }
}

function boundary(
  text,
  { entries = [], outcome = "completed", canContinue = true, tools = [] } = {}
) {
  return {
    entries,
    outcome,
    context: {
      canContinue,
      llmMessages: [
        { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
        ...tools,
      ],
    },
  }
}

test("a goal starts with delegated autonomous work and continues before settlement", async () => {
  const { goal, sentMessages, start } = makeGoal()
  const ctx = makeCtx()
  const started = await start("finish the multi-repo migration", ctx)
  assert.equal(started.level, "info")
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].message.customType, "omagents-goal")
  assert.equal(sentMessages[0].options.deliverAs, "steer")
  assert.match(sentMessages[0].message.content, /multi-repo migration/)
  assert.match(sentMessages[0].message.content, /subagent/i)
  assert.match(sentMessages[0].message.content, /sequential/i)

  const prior = { type: "custom", customType: "prior" }
  const continued = goal.beforeSettle(
    boundary("Phase 1 is committed; Phase 2 remains.", {
      entries: [prior],
    }),
    ctx
  )
  assert.equal(continued.continue, true)
  assert.equal(continued.entries[0], prior)
  assert.equal(continued.entries.length, 2)
  assert.equal(continued.entries[1].customType, "omagents-goal-continuation")
  assert.match(continued.entries[1].content, /Phase|next|unfinished/i)
  assert.match(continued.entries[1].content, /subagent/i)
})

test("a queued goal cannot continue before before_agent_start confirms delivery", async () => {
  const { goal, sentMessages } = makeGoal()
  const ctx = makeCtx()
  const started = await goal.command("finish after confirmation", ctx)
  assert.match(started.message, /queued/)
  assert.equal(goal.snapshot().status, "starting")
  assert.equal(goal.beforeSettle(boundary("premature old turn"), ctx), undefined)
  goal.beforeAgentStart({ messageType: "custom", message: sentMessages[0].message }, ctx)
  assert.equal(goal.snapshot().status, "active")
  assert.equal(goal.beforeSettle(boundary("work remains"), ctx).continue, true)
})

test("a busy steer activates through provider context without before_agent_start", async () => {
  const { goal, sentMessages } = makeGoal()
  const ctx = makeCtx()
  await goal.command("finish a busy steer", ctx)
  assert.equal(goal.snapshot().status, "starting")
  goal.context({ messages: [sentMessages[0].message] }, ctx)
  assert.equal(goal.snapshot().status, "active")
  assert.equal(goal.beforeSettle(boundary("continue the busy goal"), ctx).continue, true)
})

test("directives must be one standalone final line on a completed outcome", async () => {
  const { goal, start } = makeGoal()
  const ctx = makeCtx()
  await start("finish with valid directives", ctx)
  for (const text of [
    `do not emit ${GOAL_COMPLETE_MARKER} yet`,
    `\`${GOAL_COMPLETE_MARKER}\``,
    `work\n${GOAL_COMPLETE_MARKER}\nI still need another pass`,
  ]) {
    assert.equal(goal.beforeSettle(boundary(text), ctx).continue, true, text)
    assert.equal(goal.snapshot().status, "active")
  }
  assert.equal(
    goal.beforeSettle(boundary(`work\n${GOAL_COMPLETE_MARKER}\n${GOAL_CANCELLED_MARKER}`), ctx),
    undefined
  )
  assert.equal(goal.snapshot().reason, "conflicting-directives")
})

test("a marker cannot complete an errored outcome", async () => {
  const { goal, start } = makeGoal()
  const ctx = makeCtx()
  await start("finish despite an error", ctx)
  assert.equal(
    goal.beforeSettle(boundary(`work\n${GOAL_COMPLETE_MARKER}`, { outcome: "error" }), ctx),
    undefined
  )
  assert.equal(goal.snapshot().status, "paused")
  assert.notEqual(goal.snapshot().status, "completed")
})

test("complete, blocked, and cancelled markers stop only their own goal", async () => {
  for (const [marker, status] of [
    [GOAL_COMPLETE_MARKER, "completed"],
    [GOAL_BLOCKED_MARKER, "blocked"],
    [GOAL_CANCELLED_MARKER, "cancelled"],
  ]) {
    const { goal, start } = makeGoal()
    const ctx = makeCtx()
    await start(`finish ${status}`, ctx)
    assert.equal(goal.beforeSettle(boundary(`work\n${marker}`), ctx), undefined)
    assert.equal(goal.snapshot().status, status)
    assert.equal(goal.beforeSettle(boundary("more work remains"), ctx), undefined)
  }
})

test("markers in tool output are not accepted as goal completion", async () => {
  const { goal, start } = makeGoal()
  const ctx = makeCtx()
  await start("finish the task", ctx)
  const result = goal.beforeSettle(
    boundary("I still need to inspect it", {
      tools: [{ role: "toolResult", content: [{ type: "text", text: GOAL_COMPLETE_MARKER }] }],
    }),
    ctx
  )
  assert.equal(result.continue, true)
  assert.equal(goal.snapshot().status, "active")
})

test("an identical no-progress response pauses instead of looping", async () => {
  const { goal, notices, start } = makeGoal()
  const ctx = makeCtx()
  await start("finish the task", ctx)
  assert.equal(goal.beforeSettle(boundary("Same premature summary"), ctx).continue, true)
  assert.equal(goal.beforeSettle(boundary("Same premature summary"), ctx), undefined)
  assert.equal(goal.snapshot().status, "paused")
  assert.equal(goal.snapshot().reason, "no-progress")
  assert.ok(notices.some(([text]) => text.includes("no-progress")))
  assert.equal(goal.beforeSettle(boundary("Different work now"), ctx), undefined)
})

test("the appended goal message supplies context even when the settled context cannot continue", async () => {
  const { goal, start } = makeGoal()
  const ctx = makeCtx()
  await start("finish the task", ctx)
  const result = goal.beforeSettle(boundary("premature summary", { canContinue: false }), ctx)
  assert.equal(result.continue, true)
  assert.equal(result.entries[0].customType, "omagents-goal-continuation")
})

test("live TUI lanes settle without budget and resume the goal after they finish", async () => {
  const activeJobs = new Set(["pi-1"])
  const { goal, start } = makeGoal({ activeJobs })
  const ctx = { ...makeCtx(), mode: "tui" }
  await start("finish after the lane", ctx)
  assert.equal(
    goal.beforeSettle(boundary("I launched a lane and will let it finish"), ctx),
    undefined
  )
  assert.equal(goal.snapshot().status, "active")
  assert.equal(goal.snapshot().continuations, 0)
  assert.equal(goal.snapshot().waiting, true)

  activeJobs.clear()
  const resumed = goal.beforeSettle(boundary("The lane is done; continue integration"), ctx)
  assert.equal(resumed.continue, true)
  assert.equal(goal.snapshot().continuations, 1)
  assert.equal(goal.snapshot().waiting, false)
})

test("non-TUI waiting uses wait_for_jobs instead of idling", async () => {
  const activeJobs = new Set(["pi-1"])
  const { goal, start } = makeGoal({ activeJobs })
  const ctx = { ...makeCtx(), mode: "json" }
  await start("finish after the lane", ctx)
  const result = goal.beforeSettle(boundary("A lane is running"), ctx)
  assert.equal(result.continue, true)
  assert.match(result.entries[0].content, /wait_for_jobs/)
})

test("the continuation budget is enforced", async () => {
  const { goal, start } = makeGoal({ maxContinuations: 1 })
  const ctx = makeCtx()
  await start("finish the task", ctx)
  assert.equal(goal.beforeSettle(boundary("one"), ctx).continue, true)
  assert.equal(goal.beforeSettle(boundary("two"), ctx), undefined)
  assert.equal(goal.snapshot().reason, "continuation-budget")
})

test("abort, session replacement, and shutdown fail closed", async () => {
  const { goal, start } = makeGoal()
  const ctx = makeCtx()
  await start("finish the task", ctx)
  goal.agentSettled({ aborted: true }, ctx)
  assert.equal(goal.snapshot().status, "cancelled")

  await start("third task", ctx)
  goal.sessionStart(makeCtx("other-session"))
  assert.equal(goal.snapshot(), undefined)
  assert.equal(goal.beforeSettle(boundary("old goal"), ctx), undefined)

  await start("shutdown task", ctx)
  goal.shutdown()
  assert.equal(goal.snapshot(), undefined)
})

test("goal status, cancellation, and active-goal conflicts are explicit", async () => {
  const { goal, start } = makeGoal()
  const ctx = makeCtx()
  assert.match((await goal.command("status", ctx)).message, /No active goal/)
  await start("do the work", ctx)
  assert.equal((await goal.command("another goal", ctx)).level, "warning")
  assert.match((await goal.command("status", ctx)).message, /do the work/)
  assert.match((await goal.command("cancel", ctx)).message, /cancelled/)
  assert.equal(goal.snapshot().status, "cancelled")
})
