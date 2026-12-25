import { truncateUtf8Bytes } from "./transcript.js"

const ANSI_SEQUENCE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]?|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[PX^_][^\u001b]*(?:\u001b\\)?|[@-_])/g
const COMBINING = /\p{Mark}/u

const WIDE_RANGES = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1faff],
  [0x20000, 0x3fffd],
]

const WIDGET_LINE_BUDGET = 12
const COLLAPSED_JOB_LIMIT = 3
const PINNED_ENTRY_LINES = 8
const HISTORY_PAGE_LINES = 15

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_SEQUENCE, "")
}

function charWidth(char) {
  if (char === "\t") return 2
  if (COMBINING.test(char)) return 0
  const codePoint = char.codePointAt(0)
  for (const [start, end] of WIDE_RANGES) {
    if (codePoint >= start && codePoint <= end) {
      // Ambiguous punctuation inside the CJK block stays narrow enough here.
      if (codePoint === 0x303f) return 1
      return 2
    }
  }
  return 1
}

export function displayWidth(text) {
  let width = 0
  for (const char of stripAnsi(text)) width += charWidth(char)
  return width
}

export function truncateToWidth(text, width) {
  const plain = stripAnsi(String(text ?? ""))
  if (width <= 0) return ""
  if (displayWidth(plain) <= width) return plain
  let used = 0
  let output = ""
  for (const char of plain) {
    const size = charWidth(char)
    if (used + size > Math.max(0, width - 1)) break
    output += char
    used += size
  }
  return `${output}…`
}

export function wrapToWidth(text, width) {
  const limit = Math.max(1, Math.trunc(width))
  const lines = []
  for (const rawLine of String(text ?? "").split("\n")) {
    const plain = stripAnsi(rawLine)
    if (plain.length === 0) {
      lines.push("")
      continue
    }
    let current = ""
    let used = 0
    for (const char of plain) {
      const size = charWidth(char)
      if (used + size > limit && current.length > 0) {
        lines.push(current)
        current = ""
        used = 0
      }
      if (size > limit && current.length === 0) {
        lines.push(char)
        continue
      }
      current += char
      used += size
    }
    lines.push(current)
  }
  return lines
}

function color(theme, token, text) {
  try {
    return typeof theme?.fg === "function" ? theme.fg(token, text) : text
  } catch {
    return text
  }
}

function statusParts(state, frame) {
  if (state === "running" || state === "cancelling") {
    const frames = ["◐", "◓", "◑", "◒"]
    return { glyph: frames[Math.abs(frame) % frames.length], token: "accent" }
  }
  if (state === "completed") return { glyph: "●", token: "success" }
  if (state === "failed") return { glyph: "●", token: "error" }
  return { glyph: "●", token: "dim" }
}

function fitLine(prefixColored, plainPrefixWidth, rest, width) {
  const remaining = Math.max(0, width - plainPrefixWidth)
  return `${prefixColored}${truncateToWidth(rest, remaining)}`
}

function jobLine(job, width, theme, frame) {
  const { glyph, token } = statusParts(job.executionState, frame)
  const colored = color(theme, token, glyph)
  const activity = job.activity ? `  ${job.activity}` : ""
  const rest = ` ${job.alias} ${job.elapsedSeconds}s${activity}`
  return fitLine(colored, displayWidth(glyph), rest, width)
}

/**
 * Build the Antigravity-CLI-style live widget lines (bounded to 12 lines).
 * Keeps the editor/input queue untouched; no model context is produced.
 */
export function formatWidgetLines(model = {}, width = 80, theme) {
  const lines = []
  const frame = Number.isFinite(model.frame) ? model.frame : 0
  const active = Array.isArray(model.active) ? model.active : []
  const retained = Array.isArray(model.retained) ? model.retained : []
  const pinned = model.pinned
  const pinnedId = pinned?.id
  const others = [
    ...active.filter((job) => job.id !== pinnedId).map((job) => ({ ...job, active: true })),
    ...retained.filter((job) => job.id !== pinnedId).map((job) => ({ ...job, active: false })),
  ]
  const visibleOthers = others.slice(0, COLLAPSED_JOB_LIMIT)
  for (const job of visibleOthers) {
    lines.push(jobLine(job, width, theme, frame))
  }
  if (others.length > visibleOthers.length) {
    lines.push(truncateToWidth(`  +${others.length - visibleOthers.length} more`, width))
  }
  if (pinned) {
    const header = jobLine(pinned, width, theme, frame)
    lines.push(truncateToWidth(`${header}  pinned`, width))
    const entryLines = []
    const entries = Array.isArray(pinned.entries) ? pinned.entries : []
    for (const entry of entries) {
      for (const wrapped of wrapToWidth(entry, Math.max(1, width - 2))) {
        entryLines.push(`  ${wrapped}`)
      }
    }
    const shown = entryLines.slice(Math.max(0, entryLines.length - PINNED_ENTRY_LINES))
    if (shown.length === 0) {
      lines.push(
        truncateToWidth(`  ${pinned.reason ?? "(no transcript entries available)"}`, width)
      )
    } else {
      lines.push(...shown.map((line) => truncateToWidth(line, width)))
    }
  }
  if (lines.length === 0) return []
  const hint = pinned
    ? `/ps ${pinned.alias} unpin · /ps history ${pinned.alias} history`
    : "/ps <jobRef> pin · /ps history <jobRef> history"
  lines.push(truncateToWidth(hint, width))
  return lines.slice(0, WIDGET_LINE_BUDGET)
}

export function createWidgetComponent({ tui, theme, getModel }) {
  let disposed = false
  return {
    render(width) {
      if (disposed) return []
      try {
        return formatWidgetLines(getModel?.() ?? {}, width, theme)
      } catch {
        return []
      }
    },
    invalidate() {},
    dispose() {
      disposed = true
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
      if (follow) {
        position = Math.max(0, total - HISTORY_PAGE_LINES)
      } else {
        position = Math.min(Math.max(0, position), Math.max(0, total - HISTORY_PAGE_LINES))
      }
      const visible = wrapped.slice(position, position + HISTORY_PAGE_LINES)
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
          truncateToWidth("↑/↓ scroll · PgUp/PgDn page · f follow · esc close", width)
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
        const maxPosition = Math.max(0, total - HISTORY_PAGE_LINES)
        if (pageUp) position = Math.max(0, position - HISTORY_PAGE_LINES)
        else if (pageDown) position = Math.min(maxPosition, position + HISTORY_PAGE_LINES)
        else if (up) position = Math.max(0, position - 1)
        else if (down) position = Math.min(maxPosition, position + 1)
        follow = position >= maxPosition
        requestRender()
        return
      }
      if (text === "f" || text === "F") {
        follow = !follow
        if (follow) position = Math.max(0, (cachedTotal || 0) - HISTORY_PAGE_LINES)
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
  collapsedJobLimit: COLLAPSED_JOB_LIMIT,
  pinnedEntryLines: PINNED_ENTRY_LINES,
  historyPageLines: HISTORY_PAGE_LINES,
})
