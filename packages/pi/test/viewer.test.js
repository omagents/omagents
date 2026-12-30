import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

import {
  boundedPlainText,
  createHistoryComponent,
  createWidgetComponent,
  displayWidth,
  marqueeActivity,
  formatWidgetLines,
  stripAnsi,
  truncateToWidth,
  wrapToWidth,
} from "../src/viewer.js"

const theme = {
  fg: (token, text) => `[${token}]${text}[/]`,
}

function fakeKeys(map) {
  return {
    matches(data, action) {
      return map[action] === data
    },
  }
}

test("width helpers handle ANSI, CJK, emoji, wrapping, and truncation", () => {
  assert.equal(displayWidth("\u001b[31mred\u001b[0m"), 3)
  assert.equal(displayWidth("你好"), 4)
  assert.equal(displayWidth("😀"), 2)
  assert.equal(truncateToWidth("hello world", 5), "hell…")
  assert.equal(stripAnsi(`[accent]x[/]`), "[accent]x[/]")
  assert.deepEqual(wrapToWidth("abcdef", 3), ["abc", "def"])
  assert.deepEqual(wrapToWidth("你好世界", 4), ["你好", "世界"])
})

test("live widget renders all active lanes, queued state, and no pin or jobRef hint", () => {
  const model = {
    frame: 1,
    active: [
      {
        id: "j1",
        alias: "alpha",
        executionState: "running",
        elapsedSeconds: 12,
        activity: "bash npm test",
      },
      { id: "j4", alias: "delta", executionState: "queued", elapsedSeconds: 1 },
    ],
    retained: [
      { id: "j2", alias: "beta", executionState: "failed", elapsedSeconds: 4 },
      { id: "j3", alias: "gamma", executionState: "completed", elapsedSeconds: 2 },
    ],
  }
  const lines = formatWidgetLines(model, 60, theme)
  assert.ok(lines.length <= 12)
  assert.ok(lines.some((line) => line.includes("alpha") && line.includes("12s")))
  assert.ok(lines.some((line) => line.includes("delta") && line.includes("◌")))
  assert.ok(lines.some((line) => line.includes("[accent]")))
  assert.ok(lines.some((line) => line.includes("beta") && line.includes("[error]")))
  assert.ok(lines.some((line) => line.includes("gamma") && line.includes("[success]")))
  assert.equal(lines.length, 5, "four content rows plus one editor-spacing blank line")
  assert.equal(lines.at(-1), "")
  assert.equal(
    lines.some((line) => line.includes("/agents")),
    false
  )
  assert.equal(
    lines.some((line) => line.includes("/ps")),
    false
  )
  assert.equal(
    lines.some((line) => line.includes("pin")),
    false
  )
  assert.equal(
    lines.some((line) => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(line)),
    false
  )
  assert.equal(
    lines.some((line) => line.includes('{"')),
    false
  )
  const visibleWidth = (line) => displayWidth(line.replace(/\[\/?[a-zA-Z]+\]/g, ""))
  assert.ok(lines.every((line) => visibleWidth(line) <= 60))
  assert.deepEqual(formatWidgetLines({}, 40, theme), [])
})

test("widget tips render only beside visible rows and stay inside the height budget", () => {
  assert.deepEqual(formatWidgetLines({ tip: "Use /ps to inspect jobs." }, 60, theme), [])
  const lines = formatWidgetLines(
    {
      active: [
        {
          id: "alpha",
          alias: "alpha",
          executionState: "running",
          elapsedSeconds: 5,
          activity: "bash npm test",
        },
      ],
      tip: "Use /ps to inspect jobs.",
    },
    60,
    theme
  )
  assert.ok(lines.some((line) => line.includes("alpha")))
  assert.ok(
    lines.findIndex((line) => line.includes("Tip:") && line.includes("Use /ps to inspect jobs.")) >
      lines.findIndex((line) => line.includes("alpha"))
  )
  assert.equal(lines.at(-1), "")
})

test("completed lanes show their last tool and final message without marquee", () => {
  const lines = formatWidgetLines(
    {
      frame: 99,
      retained: [
        {
          id: "done",
          alias: "done",
          executionState: "completed",
          elapsedSeconds: 4,
          toolName: "bash",
          finalMessage: "ALPHA_DONE",
          activity: "old scrolling activity",
        },
      ],
    },
    80,
    theme
  )
  const text = lines.join("\n")
  assert.match(text, /bash ALPHA_DONE/)
  assert.doesNotMatch(text, /old scrolling activity/)
  assert.doesNotMatch(text, /jobRef|pin/)
})

test("widget component renders fresh model state and disposes", () => {
  let value = { active: [{ id: "a", alias: "a", executionState: "running", elapsedSeconds: 1 }] }
  const component = createWidgetComponent({
    tui: { requestRender() {} },
    theme,
    getModel: () => value,
  })
  assert.match(component.render(40).join("\n"), /a/)
  value = {
    active: [],
    retained: [{ id: "b", alias: "b", executionState: "completed", elapsedSeconds: 3 }],
  }
  assert.match(component.render(40).join("\n"), /b/)
  component.dispose()
  assert.deepEqual(component.render(40), [])
})

test("history component scrolls, follows, closes through done, and disposes repeatably", () => {
  const renders = []
  const closed = []
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`)
  let listener
  let unsubscribed = 0
  const component = createHistoryComponent({
    tui: { requestRender: () => renders.push("render") },
    theme,
    keybindings: fakeKeys({ "tui.select.cancel": "esc", "tui.select.up": "up" }),
    done: (value) => closed.push(value),
    title: "job transcript",
    getLines: () => lines,
    subscribe: (next) => {
      listener = next
      return () => {
        unsubscribed += 1
      }
    },
  })
  const first = component.render(50)
  assert.match(first[0], /job transcript/)
  assert.match(first[1], /16-30 of 30/)
  assert.match(first[1], /following/)
  component.handleInput("up")
  const afterUp = component.render(50)
  assert.match(afterUp[1], /15-29 of 30/)
  assert.doesNotMatch(afterUp[1], /following/)
  component.handleInput("f")
  assert.match(component.render(50)[1], /following/)
  listener?.()
  assert.ok(renders.length >= 2)
  component.handleInput("esc")
  component.handleInput("esc")
  assert.deepEqual(closed, [undefined])
  component.dispose()
  assert.equal(unsubscribed, 1)
  component.close()
})

test("widget overflow, mouse targets, marquee origin, and short history height stay bounded", () => {
  const active = Array.from({ length: 10 }, (_, index) => ({
    id: `lane-${index}`,
    alias: `lane-${index}`,
    executionState: "running",
    elapsedSeconds: index,
  }))
  const opened = []
  const component = createWidgetComponent({
    tui: { requestRender() {} },
    theme,
    getModel: () => ({ active }),
    getMaxLines: () => 6,
    onOpenLane: (id) => opened.push(id),
  })
  const lines = component.render(80)
  assert.equal(lines.length, 6)
  assert.ok(lines.some((line) => line.includes("+6 more")))
  assert.equal(lines.at(-1), "")
  assert.equal(component.handleMouse({ type: "press", button: "left", y: 5 }), undefined)
  assert.equal(formatWidgetLines({ active }, 80, theme).length, 11)
  assert.equal(component.handleMouse({ type: "press", button: "right", y: 0 }), undefined)
  assert.equal(marqueeActivity("abcdef", 0, 4), "abcd")

  const history = createHistoryComponent({
    tui: { requestRender() {}, terminal: { rows: 10 } },
    theme,
    keybindings: { matches: () => false },
    done: () => {},
    getLines: () => Array.from({ length: 30 }, (_, index) => `line ${index}`),
  })
  assert.ok(history.render(80).length <= 10)
  assert.deepEqual(opened, [])
})

test("bounded plain fallback limits lines/bytes and viewer imports no host packages", () => {
  const text = boundedPlainText(
    Array.from({ length: 100 }, (_, i) => `line-${i}-${"x".repeat(100)}`),
    {
      maxLines: 5,
      maxBytes: 120,
    }
  )
  assert.ok(text.length > 0)
  assert.ok(Buffer.byteLength(text, "utf8") <= 120)
  const source = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "viewer.js"), "utf8")
  assert.doesNotMatch(source, /from\s+["']@earendil-works\//)
  assert.doesNotMatch(source, /node:path/)
})
