import assert from "node:assert/strict"
import { test } from "node:test"

import { projectPiLanes } from "../src/lanes.js"
import { toolCallRenderer, toolResultRenderer } from "../src/tool-render.js"
import { registerPiTools } from "../src/tools.js"
import { displayWidth, formatWidgetLines, stripAnsi } from "../src/viewer.js"

const ansiTheme = {
  fg: (token, text) => `\u001b[36m${text}\u001b[0m`,
  bg: (_token, text) => `\u001b[44m${text}\u001b[0m`,
  bold: (text) => `\u001b[1m${text}\u001b[0m`,
}

const plainTheme = { fg: (_token, text) => text, bold: (text) => text }

function renderResult(name, result, options = {}, width = 100, theme = ansiTheme) {
  const component = toolResultRenderer(name)(result, { expanded: false, ...options }, theme, {
    keyHint: (_key, label) => `ctrl+o ${label}`,
  })
  const lines = component.render(width)
  for (const line of lines) {
    assert.ok(
      displayWidth(line) <= width,
      `line exceeds ${width} cells (${displayWidth(line)}): ${stripAnsi(line)}`
    )
  }
  return lines.map(stripAnsi)
}

test("live widget rows share aligned columns without a dedicated footer", () => {
  const model = {
    frame: 2,
    active: [
      {
        id: "a",
        alias: "pi-8",
        executionState: "running",
        elapsedSeconds: 36,
        activity:
          "Distinct sources 6 currently. Adding 2 = 8 max. Let us choose: 7. 2026 Q3 Monetary Policy Report PDF (pbc report hosted",
      },
      {
        id: "bb",
        alias: "long-worker-name",
        executionState: "running",
        elapsedSeconds: 7,
        activity: "write arguments truncated/unavailable",
      },
      {
        id: "c",
        alias: "pi-10",
        executionState: "queued",
        elapsedSeconds: 1,
      },
    ],
    retained: [
      {
        id: "d",
        alias: "pi-7",
        executionState: "failed",
        elapsedSeconds: 4,
        toolName: "bash",
        finalMessage: "CHILD_EXIT",
      },
    ],
  }
  const lines = formatWidgetLines(model, 100, ansiTheme)
  const plain = lines.map(stripAnsi)
  const activityColumns = [
    plain[0].indexOf("Distinct"),
    plain[1].indexOf("write"),
    plain[3].indexOf("bash"),
  ]
  assert.equal(new Set(activityColumns).size, 1, plain.join("\n"))
  assert.equal(
    plain.some((line) => line.includes("/agents")),
    false
  )
  assert.ok(plain.some((line) => line.includes("…")))
  assert.ok(plain.every((line) => !line.includes("  ame ")))
  assert.ok(lines.every((line) => displayWidth(line) <= 100))
  const ticked = formatWidgetLines({ ...model, frame: 4 }, 100, ansiTheme).map(stripAnsi)
  assert.notEqual(ticked[0][0], plain[0][0])
})

test("wait_for_jobs renderer aligns jobs, wraps activity with hanging indent, and keeps agy hints", () => {
  const call = toolCallRenderer("wait_for_jobs")(
    { jobIds: ["pi-8", "pi-9"], timeoutMs: 900000 },
    ansiTheme,
    { argsComplete: true }
  )
  assert.equal(stripAnsi(call.render(100)[0]), "● wait_for_jobs (pi-8, pi-9 · 900s)")

  const details = {
    reason: "waiting",
    waiting: true,
    elapsedSeconds: 30,
    timeoutSeconds: 900,
    activeAttemptCount: 2,
    observedAttemptCount: 2,
    persistence: "durable",
    jobs: [
      {
        alias: "pi-8",
        executionState: "running",
        elapsedSeconds: 36,
        activity:
          "Distinct sources 6 currently. Adding 2 = 8 max. Let us choose: 7. 2026 Q3 Monetary Policy Report PDF (pbc report hosted",
      },
      {
        alias: "pi-7",
        executionState: "failed",
        elapsedSeconds: 4,
        failureDigest: "CHILD_EXIT: child exited with status 1\nbash npm test",
      },
    ],
  }
  const collapsed = renderResult(
    "wait_for_jobs",
    { content: [{ type: "text", text: "raw" }], details },
    {},
    88
  )
  assert.match(collapsed[0], /^⣯ Waiting · 2 active · 0 finished · 30s of 900s$/)
  const firstRow = collapsed[1]
  const secondRow = collapsed[2]
  assert.equal(
    firstRow.indexOf("Distinct"),
    secondRow.length > 0 ? firstRow.indexOf("Distinct") : -1
  )
  assert.ok(firstRow.includes("…"))
  assert.ok(collapsed.at(-1).startsWith("└ "))
  assert.ok(collapsed.some((line) => line.includes("esc stops waiting; jobs continue")))

  const expanded = renderResult(
    "wait_for_jobs",
    { content: [{ type: "text", text: "raw" }], details },
    { expanded: true },
    88
  )
  const continuation = expanded.find((line) => line.startsWith(" ") && line.includes("Policy"))
  assert.ok(continuation)
  assert.equal(
    continuation.length - continuation.trimStart().length,
    expanded[1].indexOf("Distinct")
  )
  assert.ok(expanded.some((line) => line.includes("failure trace:")))
  assert.ok(expanded.some((line) => line.includes("bash npm test")))
})

test("wait_for_jobs collapsed render shows only changed lanes while waiting", () => {
  const details = {
    reason: "waiting",
    waiting: true,
    elapsedSeconds: 40,
    timeoutSeconds: 900,
    activeAttemptCount: 1,
    observedAttemptCount: 3,
    persistence: "durable",
    jobs: [
      {
        alias: "pi-1",
        executionState: "completed",
        elapsedSeconds: 81,
        changed: true,
        activity: "validated",
      },
      {
        alias: "pi-2",
        executionState: "completed",
        elapsedSeconds: 60,
        changed: true,
        activity: "validated",
      },
      {
        alias: "pi-3",
        executionState: "running",
        elapsedSeconds: 40,
        changed: false,
        activity: "reading",
      },
    ],
  }
  const collapsed = renderResult(
    "wait_for_jobs",
    { content: [{ type: "text", text: "raw" }], details },
    {},
    88
  )
  assert.match(collapsed[0], /Waiting · 1 active · 2 finished · 40s of 900s/)
  assert.ok(collapsed.some((line) => line.includes("pi-1")))
  assert.ok(collapsed.some((line) => line.includes("pi-2")))
  assert.equal(
    collapsed.some((line) => line.includes("pi-3")),
    false
  )
  assert.ok(collapsed.some((line) => line.includes("1 unchanged lane · ctrl+o for all lanes")))

  const expanded = renderResult(
    "wait_for_jobs",
    { content: [{ type: "text", text: "raw" }], details },
    { expanded: true },
    88
  )
  assert.ok(expanded.some((line) => line.includes("pi-3")))
  assert.equal(
    expanded.some((line) => line.includes("unchanged lane")),
    false
  )
})

test("wait_for_jobs waiting with no changed lanes stays summary-only", () => {
  const details = {
    reason: "waiting",
    waiting: true,
    elapsedSeconds: 15,
    timeoutSeconds: 900,
    activeAttemptCount: 3,
    observedAttemptCount: 3,
    persistence: "durable",
    jobs: [
      { alias: "pi-1", executionState: "running", elapsedSeconds: 15, changed: false },
      { alias: "pi-2", executionState: "running", elapsedSeconds: 15, changed: false },
      { alias: "pi-3", executionState: "running", elapsedSeconds: 15, changed: false },
    ],
  }
  const lines = renderResult(
    "wait_for_jobs",
    { content: [{ type: "text", text: "raw" }], details },
    {},
    88
  )
  assert.match(lines[0], /Waiting · 3 active · 0 finished · 15s of 900s/)
  assert.equal(
    lines.some((line) => line.includes("pi-1") || line.includes("pi-2") || line.includes("pi-3")),
    false
  )
  assert.ok(lines.some((line) => line.includes("3 unchanged lanes · ctrl+o for all lanes")))
})

test("wait_for_jobs renderer bounds collapsed rows and never shows raw JSON", () => {
  const jobs = Array.from({ length: 12 }, (_, index) => ({
    alias: `pi-${index + 1}`,
    executionState: "running",
    elapsedSeconds: index,
    activity: `working on task ${index + 1}`,
  }))
  const lines = renderResult(
    "wait_for_jobs",
    {
      content: [{ type: "text", text: '{"secret":true}' }],
      details: {
        reason: "timeout",
        waiting: false,
        elapsedSeconds: 120,
        timeoutSeconds: 120,
        activeAttemptCount: 12,
        observedAttemptCount: 12,
        persistence: "isolated",
        jobs,
      },
    },
    {},
    80
  )
  assert.ok(lines.length <= 13)
  assert.ok(lines.some((line) => line.includes("+4 more")))
  assert.ok(lines.some((line) => line.includes("isolated board")))
  assert.equal(
    lines.some((line) => line.includes('{"')),
    false
  )
})

test("parallel_status renders an aligned table instead of raw JSON", () => {
  const lines = renderResult(
    "parallel_status",
    {
      content: [{ type: "text", text: '{"tasks":[{"alias":"pi-1"}]}' }],
      details: {
        pendingOutcomes: 1,
        persistence: { mode: "durable" },
        tasks: [
          {
            alias: "pi-1",
            executionState: "completed",
            elapsedSeconds: 12,
            notificationState: "pending",
            description: "scan",
            resultPreview: "done: found 3 items",
            artifacts: [{ id: "a" }],
          },
          {
            alias: "pi-2",
            executionState: "running",
            elapsedSeconds: 5,
            description: "research market",
          },
        ],
      },
    },
    {},
    90
  )
  assert.equal(
    lines.some((line) => line.includes('{"')),
    false
  )
  assert.match(lines[0], /pi-1\s+Done\s+12s\s+done: found 3 items/)
  assert.match(lines[1], /pi-2\s+Running\s+5s\s+research market/)
  assert.match(lines.at(-1), /2 jobs · 1 running · 1 pending outcome · durable/)
  assert.ok(lines.every((line) => !/^\s*$/.test(line)))
})

test("registered Pi tools expose call and result renderers that stay width bounded", () => {
  const registered = []
  registerPiTools(
    { registerTool: (definition) => registered.push(definition) },
    { core: {}, ensureBoard: async () => undefined, getSessionId: () => "p1" }
  )
  assert.equal(registered.length, 8)
  for (const tool of registered) {
    assert.equal(typeof tool.renderCall, "function", tool.name)
    assert.equal(typeof tool.renderResult, "function", tool.name)
    const callLines = tool
      .renderCall(
        tool.name === "wait_for_jobs" ? { jobIds: ["pi-1"], timeoutMs: 1000 } : {},
        ansiTheme,
        { argsComplete: true }
      )
      .render(70)
    assert.ok(callLines.length >= 1)
    assert.ok(
      callLines.every((line) => displayWidth(line) <= 70),
      tool.name
    )
    const resultLines = tool
      .renderResult(
        { content: [{ type: "text", text: "plain fallback" }], details: undefined },
        { expanded: false, isPartial: false },
        ansiTheme,
        { isError: tool.name === "cancel_task" }
      )
      .render(70)
    assert.ok(resultLines.length >= 1, tool.name)
    assert.ok(
      resultLines.every((line) => displayWidth(line) <= 70),
      tool.name
    )
  }
  const wait = registered.find((tool) => tool.name === "wait_for_jobs")
  const empty = wait
    .renderResult(
      { content: [{ type: "text", text: "raw" }], details: { reason: "no-active", jobs: [] } },
      { expanded: false },
      plainTheme,
      {}
    )
    .render(60)
  assert.match(empty.join("\n"), /No active jobs/)
})

test("projected lanes preserve launch order and expose the public alias", () => {
  const base = (id, launchedAt, extra = {}) => ({
    id,
    alias: `pi-${id}`,
    host: "pi",
    profileId: "profile-1",
    parentSessionId: "p1",
    agent: "pi",
    description: id,
    executionState: "running",
    launchedAt,
    updatedAt: launchedAt,
    launch: { schemaVersion: 1, hostAttemptId: `attempt-${id}` },
    ...extra,
  })
  const lanes = projectPiLanes([
    base("z", 30, { childName: "late" }),
    base("a", 10, { childName: "early" }),
  ])
  assert.deepEqual(
    lanes.map((lane) => lane.alias),
    ["pi-a", "pi-z"]
  )
})
