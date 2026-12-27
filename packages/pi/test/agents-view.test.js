import assert from "node:assert/strict"
import { test } from "node:test"

import { createAgentsComponent, formatRosterLines } from "../src/agents-view.js"
import { displayWidth } from "../src/unicode.js"
import { displayWidth as ansiDisplayWidth, stripAnsi } from "../src/viewer.js"

const plainTheme = { fg: (_token, text) => text, bg: (_token, text) => text }

function lane(id, overrides = {}) {
  return {
    id,
    name: id,
    childName: id,
    alias: `pi-${id}`,
    executionState: "running",
    elapsedSeconds: 4,
    state: "active",
    executionState: "running",
    attemptIds: [id],
    activeAttemptId: id,
    latestJobId: id,
    queuedAttemptIds: [],
    resumable: true,
    ...overrides,
  }
}

function model(lanes, selectedLaneId, lines = ["line 1", "line 2", "line 3"]) {
  return {
    lanes,
    selectedLaneId,
    transcript: { lines, activeAttemptId: selectedLaneId, queuedCount: 1 },
  }
}

test("wide roster uses separate sections, aligned panes, and no raw JSON or UUIDs", () => {
  const lanes = [
    lane("a".repeat(32), { activity: "bash npm test" }),
    lane("b", { executionState: "queued", state: "queued" }),
  ]
  const { lines, targets } = formatRosterLines(model(lanes, lanes[0].id), 120, plainTheme)
  const text = lines.join("\n")
  assert.match(text, /Roster/)
  assert.match(text, /Transcript/)
  assert.match(text, /Subagents · 1 active · 1 queued/)
  assert.equal(text.includes('{"'), false)
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(text), false)
  assert.ok(lines.every((line) => displayWidth(line) <= 120))
  assert.equal(targets.filter(Boolean).length, 2)
})

test("medium and narrow layouts stay within display cells and readable", () => {
  const lanes = [lane("👨‍👩‍👧‍👦".repeat(8), { activity: "read 👨‍👩‍👧‍👦.md" })]
  for (const width of [40, 80]) {
    const { lines } = formatRosterLines(model(lanes, lanes[0].id), width, plainTheme)
    assert.ok(lines.every((line) => displayWidth(line) <= width))
    assert.equal(
      lines.some((line) => line.includes('{"')),
      false
    )
  }
})

test("keyboard details and exact queued cancellation", () => {
  const lanes = [
    lane("active", { activeAttemptId: "active", latestJobId: "active" }),
    lane("queued", {
      executionState: "queued",
      state: "queued",
      activeAttemptId: undefined,
      latestJobId: "queued",
    }),
  ]
  const calls = []
  const component = createAgentsComponent({
    tui: { requestRender() {}, terminal: { rows: 12 } },
    theme: plainTheme,
    keybindings: { matches: () => false },
    done: () => {},
    getModel: () => model(lanes, "queued", ["one", "two", "three", "four"]),
    onCancel: async (target) => {
      calls.push(target)
      return { accepted: true, executionState: "cancelled" }
    },
  })
  component.handleInput("c")
  const confirmation = component.render(100).join("\n")
  assert.match(confirmation, /queued/)
  assert.match(confirmation, /queued/)
  component.handleInput("y")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].attemptId, "queued")
  assert.equal(calls[0].queueState, "queued")
})

test("a stale confirmation cancels nothing after the visible target changes", () => {
  const lanes = [
    lane("first", { activeAttemptId: "first", latestJobId: "first" }),
    lane("second", {
      executionState: "queued",
      state: "queued",
      activeAttemptId: undefined,
      latestJobId: "second",
    }),
  ]
  const calls = []
  const component = createAgentsComponent({
    tui: { requestRender() {}, terminal: { rows: 12 } },
    theme: plainTheme,
    keybindings: { matches: () => false },
    done: () => {},
    getModel: () => model(lanes, "first", ["one", "two"]),
    onCancel: async (target) => {
      calls.push(target)
      return { accepted: false, executionState: "stale" }
    },
  })
  component.handleInput("c")
  lanes[0].executionState = "completed"
  lanes[1].executionState = "running"
  component.handleInput("y")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].attemptId, "first")
  assert.equal(calls[0].queueState, "active")
  assert.equal(
    calls.some((call) => call.attemptId === "second"),
    false
  )
})

test("ANSI wide and medium panes expose the selected transcript without column drift", () => {
  const ansiTheme = {
    fg: (_token, text) => `\u001b[36m${text}\u001b[0m`,
    bg: (_token, text) => `\u001b[44m${text}\u001b[0m`,
  }
  const lanes = [lane("first", { activity: "bash npm test" }), lane("second")]
  for (const width of [120, 80]) {
    const { lines } = formatRosterLines(
      model(lanes, "first", ["selected transcript"]),
      width,
      ansiTheme
    )
    assert.ok(lines.every((line) => ansiDisplayWidth(line) <= width))
    assert.ok(lines.some((line) => stripAnsi(line).includes("selected transcript")))
    const dividers = lines.filter((line) => stripAnsi(line).includes("│"))
    if (width === 120) {
      assert.ok(dividers.every((line) => stripAnsi(line).indexOf("│") === 32))
    }
  }
})

test("selection drives transcript and exact cancellation without full UUIDs", () => {
  const firstId = "11111111-1111-1111-1111-111111111111"
  const secondId = "22222222-2222-2222-2222-222222222222"
  const lanes = [
    lane(firstId, { name: "first", childName: "first" }),
    lane(secondId, { name: "second", childName: "second" }),
  ]
  const calls = []
  const component = createAgentsComponent({
    tui: { requestRender() {}, terminal: { rows: 18 } },
    theme: plainTheme,
    keybindings: { matches: () => false },
    done: () => {},
    getModel: (selected = firstId) => model(lanes, selected, [`transcript ${selected}`]),
    onCancel: async (target) => {
      calls.push(target)
      return { accepted: true, executionState: "cancelled" }
    },
  })
  component.render(120)
  component.handleInput("\u001b[B")
  assert.match(component.render(120).join("\n"), new RegExp(`transcript ${secondId}`))
  component.handleInput("c")
  const confirmation = component.render(120).join("\n")
  assert.match(confirmation, /second/)
  assert.equal(confirmation.includes(secondId), false)
  component.handleInput("y")
  assert.equal(calls[0].attemptId, secondId)
})

test("mouse press/click opens details and wheel follows transcript bounds", () => {
  const lanes = [lane("alpha", { activity: "bash npm test" }), lane("beta")]
  const component = createAgentsComponent({
    tui: { requestRender() {}, terminal: { rows: 6 } },
    theme: plainTheme,
    keybindings: { matches: () => false },
    done: () => {},
    getModel: () => model(lanes, "alpha", ["one", "two", "three", "four", "five"]),
    onCancel: async () => ({ accepted: true, executionState: "cancelled" }),
  })
  component.render(100)
  const pressed = component.handleMouse({ type: "press", button: "left", x: 0, y: 3 })
  assert.deepEqual(pressed, { handled: true, render: false })
  component.handleMouse({ type: "click", button: "left", x: 0, y: 3 })
  const details = component.render(100).join("\n")
  assert.match(details, /alpha/)
  assert.match(details, /five/)
  component.handleMouse({ type: "wheel", wheelDelta: 2, x: 0, y: 0 })
  assert.doesNotThrow(() => component.render(100))
})

test("split transcript scrolling steps by the visible pane geometry", () => {
  const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`)
  const component = createAgentsComponent({
    tui: { requestRender() {}, terminal: { rows: 30 } },
    theme: plainTheme,
    keybindings: { matches: () => false },
    done: () => {},
    getModel: () => model([lane("alpha")], "alpha", lines),
  })
  component.render(120)
  component.handleInput("\t")
  component.handleInput("\u001b[A")
  const rendered = component.render(120)
  assert.ok(rendered.some((line) => line.includes("line 4")))
  assert.equal(
    rendered.some((line) => /│ line 1(?:\s|$)/.test(line)),
    false
  )
  assert.equal(
    rendered.some((line) => /│ line 12(?:\s|$)/.test(line)),
    false
  )
})
