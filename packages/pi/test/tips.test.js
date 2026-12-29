import assert from "node:assert/strict"
import { test } from "node:test"

import { createTipRotation, PI_TIPS } from "../src/tips.js"
import { displayWidth, renderTipLine, stripAnsi } from "../src/viewer.js"

test("the tip catalog covers Pi commands, tools, research, skills, and safety", () => {
  assert.ok(PI_TIPS.length >= 30)
  assert.equal(new Set(PI_TIPS).size, PI_TIPS.length)
  const text = PI_TIPS.join("\n")
  for (const required of [
    "/ps",
    "/agents",
    "/send",
    "wait_for_jobs",
    "cancel_task",
    "subagent_log",
    "parallel_status",
    "read_artifact",
    "research_status",
    "lsp",
    ".omagents/venv",
    "omagents-pi-doctor",
  ]) {
    assert.ok(text.includes(required), `tip catalog omits ${required}`)
  }
  for (const tip of PI_TIPS) {
    assert.ok(!tip.includes("\n"))
    assert.ok(displayWidth(`Tip: ${tip}`) <= 90, tip)
  }
})

test("tip rotation covers the catalog, avoids immediate repeats, and resets", () => {
  const rotation = createTipRotation({ random: () => 0.5 })
  const seen = []
  let previous = rotation.current()
  seen.push(previous)
  for (let index = 1; index < PI_TIPS.length; index += 1) {
    const next = rotation.advance()
    assert.notEqual(next, previous)
    seen.push(next)
    previous = next
  }
  assert.equal(new Set(seen).size, PI_TIPS.length)
  assert.notEqual(rotation.advance(), previous)
  assert.equal(rotation.reset(), rotation.current())
  assert.equal(rotation.advance() === rotation.current(), true)
})

test("tip rendering stays on one width-bounded line", () => {
  const theme = { fg: (token, text) => `\u001b[36m${text}\u001b[0m` }
  const line = renderTipLine(PI_TIPS[0], 24, theme)
  assert.ok(stripAnsi(line).startsWith("Tip: "))
  assert.ok(stripAnsi(line).endsWith("…"))
  assert.equal(displayWidth(line), 24)
  assert.equal(stripAnsi(line).includes("\n"), false)
  for (let width = 1; width < 8; width += 1) {
    assert.ok(displayWidth(renderTipLine(PI_TIPS[0], width, theme)) <= width)
  }
})
