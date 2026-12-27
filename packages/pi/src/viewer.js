import { truncateUtf8Bytes } from "./transcript.js"
import {
  displayWidth as unicodeDisplayWidth,
  padEndToWidth,
  sliceByDisplayWidth,
  truncateToWidth as unicodeTruncateToWidth,
  wrapToWidth as unicodeWrapToWidth,
} from "./unicode.js"

const ANSI_SEQUENCE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]?|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[PX^_][^\u001b]*(?:\u001b\\)?|[@-_])/g

const WIDGET_LINE_BUDGET = 12
const HISTORY_PAGE_LINES = 15

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_SEQUENCE, "")
}

export const displayWidth = (text) => unicodeDisplayWidth(stripAnsi(text))
export const truncateToWidth = (text, width) => unicodeTruncateToWidth(stripAnsi(text), width)
export const wrapToWidth = (text, width) => unicodeWrapToWidth(stripAnsi(text), width)

function color(theme, token, text) {
  try {
    return typeof theme?.fg === "function" ? theme.fg(token, text) : text
  } catch {
    return text
  }
}

const SPINNER_FRAMES = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"]
const STATE_LABELS = Object.freeze({
  running: "Running",
  cancelling: "Cancelling",
  queued: "Queued",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
  orphaned: "Failed",
  unknown: "Unknown",
})

export function stateLabel(state) {
  return STATE_LABELS[state] ?? "Unknown"
}

/** Shared state glyph and theme token used by every live lane surface. */
export function stateGlyph(state, frame = 0) {
  if (state === "running" || state === "cancelling") {
    const frames = SPINNER_FRAMES
    return {
      glyph: frames[Math.abs(Math.trunc(frame)) % frames.length],
      token: "accent",
    }
  }
  if (state === "queued") return { glyph: "◌", token: "dim" }
  if (state === "completed") return { glyph: "●", token: "success" }
  if (state === "failed") return { glyph: "●", token: "error" }
  if (state === "cancelled" || state === "interrupted") return { glyph: "●", token: "warning" }
  return { glyph: "●", token: "dim" }
}

function padPlainEnd(text, width) {
  const value = String(text ?? "")
  return `${value}${" ".repeat(Math.max(0, width - displayWidth(value)))}`
}

function padPlainStart(text, width) {
  const value = String(text ?? "")
  return `${" ".repeat(Math.max(0, width - displayWidth(value)))}${value}`
}

function paint(theme, token, text, selected = false) {
  const value = selected ? background(theme, "selectedBg", String(text ?? "")) : String(text ?? "")
  return color(theme, token, value)
}

function laneLabel(job) {
  return job.alias ?? job.childName ?? job.name ?? "lane"
}

function laneActivity(job) {
  const terminal = !["running", "cancelling", "queued"].includes(job.executionState)
  const raw = terminal
    ? [job.toolName, job.finalMessage ?? job.resultSummary].filter(Boolean).join(" ")
    : (job.activity ?? "")
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

function laneColumns(jobs, width) {
  const showState = width >= 56
  const maxName = width >= 72 ? 16 : 12
  const longestName = Math.max(
    1,
    ...jobs.map((job) => displayWidth(truncateToWidth(laneLabel(job), maxName)))
  )
  const nameWidth = Math.max(Math.min(6, maxName), Math.min(maxName, longestName))
  const stateWidth = showState
    ? Math.max(...jobs.map((job) => displayWidth(stateLabel(job.executionState))))
    : 0
  const elapsedWidth = Math.max(
    3,
    ...jobs.map((job) => displayWidth(`${job.elapsedSeconds ?? 0}s`))
  )
  return { showState, nameWidth, stateWidth, elapsedWidth }
}

function jobLine(job, width, theme, frame, columns) {
  const { glyph, token } = stateGlyph(job.executionState, frame)
  const terminal = !["running", "cancelling", "queued"].includes(job.executionState)
  const name = padPlainEnd(truncateToWidth(laneLabel(job), columns.nameWidth), columns.nameWidth)
  const stateText = columns.showState
    ? padPlainEnd(stateLabel(job.executionState), columns.stateWidth)
    : ""
  const elapsed = padPlainStart(`${job.elapsedSeconds ?? 0}s`, columns.elapsedWidth)
  const prefixWidth =
    2 +
    columns.nameWidth +
    2 +
    (columns.showState ? columns.stateWidth + 2 : 0) +
    columns.elapsedWidth +
    2
  const activityWidth = Math.max(0, width - prefixWidth)
  const activityText = laneActivity(job)
  const activity = activityWidth >= 4 ? truncateToWidth(activityText, activityWidth) : ""
  const statePart = columns.showState ? `${paint(theme, token, stateText)}  ` : ""
  const terminalToken = terminal ? token : undefined
  return `${paint(theme, token, glyph)} ${name}  ${statePart}${paint(theme, "dim", elapsed)}${
    activity ? `  ${terminalToken ? paint(theme, terminalToken, activity) : activity}` : ""
  }`
}

/** One moving activity window per shared 250 ms frame; short text stays still. */
export function marqueeActivity(text, frame = 0, width = 80) {
  const value = String(text ?? "")
  if (width <= 0) return ""
  if (displayWidth(value) <= width) return value
  if (width < 4) return truncateToWidth(value, width)
  const cells = displayWidth(value)
  const gap = Math.min(4, width)
  const cycle = cells + gap
  const offset = frame <= 0 ? 0 : (Math.floor(Math.abs(frame) / 2) * 2) % cycle
  if (offset >= cells) return sliceByDisplayWidth(value, 0, width)
  return sliceByDisplayWidth(value, offset, width)
}

/**
 * Antigravity-CLI-style live lanes: every active lane gets one row. Recent
 * terminal rows stay bounded, and no model context is produced.
 */
function buildWidgetLines(model = {}, width = 80, theme, { maxLines } = {}) {
  const frame = Number.isFinite(model.frame) ? model.frame : 0
  const active = Array.isArray(model.active) ? model.active : []
  const retained = Array.isArray(model.retained) ? model.retained.slice(0, 3) : []
  const jobs = [...active, ...retained]
  if (jobs.length === 0) return { lines: [], targets: [] }
  const columns = laneColumns(jobs, width)
  const body = jobs.map((job) => jobLine(job, width, theme, frame, columns))
  const targets = jobs.map((job) => job.id)
  const footer = truncateToWidth(
    jobs.length > 3 ? "└ ↑/↓ or click to inspect · /agents" : "└ /agents · Enter details",
    width
  )
  const limit = Math.max(1, maxLines ?? WIDGET_LINE_BUDGET)
  if (body.length + 1 <= limit)
    return { lines: [...body, footer], targets: [...targets, undefined] }
  const bodySlots = Math.max(0, limit - 2)
  const hidden = Math.max(0, body.length - bodySlots)
  const lines = body.slice(0, bodySlots)
  const lineTargets = targets.slice(0, bodySlots)
  if (limit >= 2) {
    lines.push(truncateToWidth(`└ +${hidden} more`, width))
    lineTargets.push(undefined)
    lines.push(footer)
    lineTargets.push(undefined)
  } else {
    lines.push(truncateToWidth(`└ +${hidden} more`, width))
    lineTargets.push(undefined)
  }
  return { lines, targets: lineTargets }
}

export function formatWidgetLines(model = {}, width = 80, theme, options = {}) {
  return buildWidgetLines(model, width, theme, options).lines
}

export function createWidgetComponent({ tui, theme, getModel, getMaxLines, onOpenLane }) {
  let disposed = false
  let pressedLaneId
  let lineTargets = []
  return {
    render(width) {
      if (disposed) return []
      try {
        const rendered = buildWidgetLines(getModel?.() ?? {}, width, theme, {
          maxLines: getMaxLines?.(),
        })
        lineTargets = rendered.targets
        return rendered.lines
      } catch {
        lineTargets = []
        return []
      }
    },
    handleMouse(event) {
      if (disposed) return undefined
      if (event.button !== undefined && event.button !== "left") return undefined
      if (event.type === "press") {
        const laneId = lineTargets[event.y]
        if (!laneId) return undefined
        pressedLaneId = laneId
        return { handled: true, render: false }
      }
      if (event.type === "click") {
        const laneId = lineTargets[event.y]
        if (!laneId || laneId !== pressedLaneId) return undefined
        pressedLaneId = undefined
        try {
          onOpenLane?.(laneId)
        } catch {
          // Opening a panel never changes the lane outcome.
        }
        return { handled: true, render: true }
      }
      if (event.type === "drag") {
        pressedLaneId = undefined
        return { handled: true, render: false }
      }
      return undefined
    },
    invalidate() {},
    dispose() {
      disposed = true
      pressedLaneId = undefined
      lineTargets = []
    },
  }
}

function matchesKey(keybindings, data, action) {
  try {
    if (typeof keybindings?.matches === "function" && keybindings.matches(data, action)) {
      return true
    }
  } catch {
    // Fall through to raw escape sequences for hosts without a matcher.
  }
  return false
}

/**
 * Scrollable history overlay component. Input stays keyboard-driven; the
 * component closes through `done()`, and `close()`/`dispose()` are repeat-safe
 * for shutdown cleanup.
 */
export function createHistoryComponent({
  tui,
  theme,
  keybindings,
  done,
  title = "Subagent history",
  getLines,
  subscribe,
}) {
  let position = 0
  let follow = true
  let disposed = false
  let closed = false
  let cachedWidth
  let cachedLines
  let cachedTotal = 0

  function allWrapped(width) {
    const source = typeof getLines === "function" ? getLines() : []
    const wrapped = []
    for (const line of source) {
      for (const part of wrapToWidth(line, Math.max(1, width))) wrapped.push(part)
    }
    return wrapped
  }

  function invalidate() {
    cachedWidth = undefined
    cachedLines = undefined
  }

  function requestRender() {
    if (disposed) return
    invalidate()
    try {
      tui?.requestRender?.()
    } catch {
      // A render request failure never changes the transcript.
    }
  }

  const unsubscribe =
    typeof subscribe === "function"
      ? subscribe(() => {
          if (!disposed) requestRender()
        })
      : () => {}

  function cleanup() {
    if (disposed) return
    disposed = true
    try {
      unsubscribe?.()
    } catch {
      // Listener cleanup stays best-effort.
    }
  }

  function finish() {
    if (closed) return
    closed = true
    cleanup()
    try {
      done?.(undefined)
    } catch {
      // Pi disposes the component even if completion throws.
    }
  }

  const component = {
    render(width) {
      if (disabled()) return []
      if (cachedWidth === width && cachedLines) return cachedLines
      const wrapped = allWrapped(width)
      const total = wrapped.length
      const pageLines = historyPageSize(tui)
      if (follow) {
        position = Math.max(0, total - pageLines)
      } else {
        position = Math.min(Math.max(0, position), Math.max(0, total - pageLines))
      }
      const visible = wrapped.slice(position, position + pageLines)
      const startLine = total === 0 ? 0 : position + 1
      const endLine = Math.min(total, position + visible.length)
      const lines = [
        color(theme, "accent", truncateToWidth(title, width)),
        truncateToWidth(
          `${startLine}-${endLine} of ${total}${follow ? " · following" : ""}`,
          width
        ),
        ...visible.map((line) => truncateToWidth(line, width)),
        color(
          theme,
          "dim",
          truncateToWidth(
            width < 60
              ? "↑/↓ · f follow · esc close"
              : "↑/↓ scroll · PgUp/PgDn · f follow · esc close",
            width
          )
        ),
      ]
      cachedWidth = width
      cachedLines = lines
      cachedTotal = total
      return lines
    },
    handleInput(data) {
      if (disabled()) return
      if (
        matchesKey(keybindings, data, "tui.select.cancel") ||
        data === "\u001b" ||
        data === "\u0003"
      ) {
        finish()
        return
      }
      const text = String(data ?? "")
      const up =
        matchesKey(keybindings, data, "tui.select.up") || text === "\u001b[A" || text === "k"
      const down =
        matchesKey(keybindings, data, "tui.select.down") || text === "\u001b[B" || text === "j"
      const pageUp = matchesKey(keybindings, data, "tui.select.pageUp") || text === "\u001b[5~"
      const pageDown = matchesKey(keybindings, data, "tui.select.pageDown") || text === "\u001b[6~"
      if (up || down || pageUp || pageDown) {
        const total = cachedTotal || allWrapped(cachedWidth ?? 80).length
        const pageLines = historyPageSize(tui)
        const maxPosition = Math.max(0, total - pageLines)
        if (pageUp) position = Math.max(0, position - pageLines)
        else if (pageDown) position = Math.min(maxPosition, position + pageLines)
        else if (up) position = Math.max(0, position - 1)
        else if (down) position = Math.min(maxPosition, position + 1)
        follow = position >= maxPosition
        requestRender()
        return
      }
      if (text === "f" || text === "F") {
        follow = !follow
        if (follow) position = Math.max(0, (cachedTotal || 0) - historyPageSize(tui))
        requestRender()
      }
    },
    invalidate,
    dispose: cleanup,
    close: finish,
  }

  function disabled() {
    return disposed
  }

  return component
}

/** Bounded plain-text fallback for non-TUI hosts. */
export function boundedPlainText(lines, { maxLines = 50, maxBytes = 8192 } = {}) {
  const selected = lines.slice(0, maxLines).join("\n")
  return truncateUtf8Bytes(selected, maxBytes).text
}

export const VIEWER_LIMITS = Object.freeze({
  widgetLineBudget: WIDGET_LINE_BUDGET,
  historyPageLines: HISTORY_PAGE_LINES,
})

function historyPageSize(tui) {
  const rows = Number(tui?.terminal?.rows)
  if (!Number.isFinite(rows) || rows <= 0) return HISTORY_PAGE_LINES
  return Math.max(3, Math.min(HISTORY_PAGE_LINES, rows - 4))
}
