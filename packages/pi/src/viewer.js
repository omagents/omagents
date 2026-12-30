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

function liveColumns(jobs, width) {
  const maxName = width >= 72 ? 20 : 14
  const longestName = Math.max(
    1,
    ...jobs.map((job) => displayWidth(truncateToWidth(laneLabel(job), maxName)))
  )
  const nameWidth = Math.max(4, Math.min(maxName, longestName))
  const elapsedWidth = Math.max(
    3,
    ...jobs.map((job) => displayWidth(`${job.elapsedSeconds ?? 0}s`))
  )
  return { nameWidth, elapsedWidth }
}

/**
 * One row of the live strip: glyph, padded label, right-aligned elapsed, then
 * the current activity in the remaining cells. Running rows keep the label and
 * activity in the normal output color so only the spinner carries the accent;
 * settled rows tint label and glyph together so the eye reads state first.
 */
function liveRow(job, width, theme, frame, columns) {
  const state = job.executionState
  const { glyph, token } = stateGlyph(state, frame)
  const running = state === "running" || state === "cancelling" || state === "queued"
  const label = truncateToWidth(laneLabel(job), columns.nameWidth)
  const name = running
    ? padPlainEnd(label, columns.nameWidth)
    : paint(theme, token, padPlainEnd(label, columns.nameWidth))
  const elapsed = paint(
    theme,
    "dim",
    padPlainStart(`${job.elapsedSeconds ?? 0}s`, columns.elapsedWidth)
  )
  const prefixWidth = 2 + columns.nameWidth + 2 + columns.elapsedWidth + 2
  const activityWidth = Math.max(0, width - prefixWidth)
  const activityText = laneActivity(job)
  const activity = activityWidth >= 4 ? truncateToWidth(activityText, activityWidth) : ""
  const activityToken = running ? "toolOutput" : "dim"
  return `${paint(theme, token, glyph)} ${name}  ${elapsed}${
    activity ? `  ${paint(theme, activityToken, activity)}` : ""
  }`
}

/**
 * Live activity strip above the editor. It lists what is running right now:
 * in-flight parent tools and background lanes share one bounded list. Running
 * rows come first; recently settled rows keep a slot only while there is spare
 * room, so finished work never crowds out live work. No model context is
 * produced.
 */
function buildWidgetLines(model = {}, width = 80, theme, { maxLines } = {}) {
  const frame = Number.isFinite(model.frame) ? model.frame : 0
  const active = Array.isArray(model.active) ? model.active : []
  const retained = Array.isArray(model.retained) ? model.retained : []
  const jobs = [...active, ...retained]
  if (jobs.length === 0) return { lines: [], targets: [] }
  const columns = liveColumns(jobs, width)
  const body = jobs.map((job) => liveRow(job, width, theme, frame, columns))
  const targets = jobs.map((job) => job.id)
  const tip =
    typeof model.tip === "string" && model.tip.trim()
      ? [renderTipLine(model.tip, width, theme)]
      : []
  const limit =
    Number.isFinite(maxLines) && maxLines > 0
      ? Math.max(2, Math.floor(maxLines))
      : WIDGET_LINE_BUDGET
  // Reserve one empty line below the content so the widget never touches the
  // editor border. The tip belongs to the live strip, so it shares that budget
  // with the rows and disappears with them instead of owning a separate mode.
  const contentLimit = Math.max(1, limit - 1)
  const bodyLimit = Math.max(0, contentLimit - tip.length)
  if (body.length <= bodyLimit) {
    return {
      lines: [...body, ...tip, ""],
      targets: [...targets, ...tip.map(() => undefined), undefined],
    }
  }
  if (bodyLimit === 0) {
    return { lines: [...tip, ""], targets: [...tip.map(() => undefined), undefined] }
  }
  const bodySlots = Math.max(0, bodyLimit - 1)
  const hidden = body.length - bodySlots
  const lines = body.slice(0, bodySlots)
  const lineTargets = targets.slice(0, bodySlots)
  lines.push(truncateToWidth(`└ +${hidden} more`, width), ...tip, "")
  lineTargets.push(undefined, ...tip.map(() => undefined), undefined)
  return { lines, targets: lineTargets }
}

/** Render the AGY-style one-line hint; narrow terminals use a stable ellipsis. */
export function renderTipLine(text, width = 80, theme) {
  const safeWidth = Math.max(1, Number(width) || 1)
  const prefix = "Tip: "
  if (safeWidth < displayWidth(prefix)) {
    const short = truncateToWidth("Tip:", safeWidth)
    return typeof theme?.fg === "function" ? theme.fg("accent", short) : short
  }
  const body = truncateToWidth(String(text ?? ""), safeWidth - displayWidth(prefix))
  const accent = typeof theme?.fg === "function" ? theme.fg("accent", "Tip:") : "Tip:"
  const detail = typeof theme?.fg === "function" ? theme.fg("dim", body) : body
  return `${accent}${detail ? ` ${detail}` : ""}`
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
