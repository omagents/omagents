import { displayWidth, stateGlyph, stateLabel, truncateToWidth, wrapToWidth } from "./viewer.js"

const RESET = "\u001b[0m"

function color(theme, token, text) {
  try {
    return typeof theme?.fg === "function" ? theme.fg(token, text) : text
  } catch {
    return text
  }
}

function background(theme, token, text) {
  try {
    return typeof theme?.bg === "function" ? theme.bg(token, text) : text
  } catch {
    return text
  }
}

function padAnsi(text, width) {
  return `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`
}

const FULL_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function laneName(lane) {
  const alias = lane?.alias
  if (alias && !FULL_UUID.test(alias)) return alias
  return lane?.childName ?? lane?.name ?? alias ?? "lane"
}

function displayState(lane) {
  if (lane?.state === "queued" || lane?.executionState === "queued") return "queued"
  if (lane?.state === "orphaned") return "orphaned"
  return lane?.executionState ?? "unknown"
}

function glyphFor(lane, frame = 0) {
  return stateGlyph(displayState(lane), frame)
}

function laneActivity(lane) {
  const state = displayState(lane)
  const terminal = !["running", "cancelling", "queued"].includes(state)
  const raw = terminal
    ? [lane.toolName, lane.finalMessage ?? lane.resultSummary].filter(Boolean).join(" ")
    : (lane.activity ?? "")
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

function padPlain(text, width, align = "end") {
  const value = String(text ?? "")
  const fill = " ".repeat(Math.max(0, width - displayWidth(value)))
  return align === "start" ? `${fill}${value}` : `${value}${fill}`
}

function laneRow(lane, width, selected, theme, frame, nameCells) {
  const { glyph, token } = glyphFor(lane, frame)
  const safeNameCells = Math.max(1, nameCells)
  const name = padPlain(truncateToWidth(laneName(lane), safeNameCells), safeNameCells)
  const elapsed = padPlain(`${lane.elapsedSeconds ?? 0}s`, 5, "start")
  const prefixWidth = 2 + safeNameCells + 1 + 5 + 2
  const activityWidth = Math.max(0, width - prefixWidth)
  const activityText = laneActivity(lane)
  const activity = activityWidth >= 4 ? truncateToWidth(activityText, activityWidth) : ""
  const row = truncateToWidth(
    `${glyph} ${name} ${elapsed}${activity ? `  ${activity}` : ""}`,
    width
  )
  return color(theme, token, selected ? background(theme, "selectedBg", row) : row)
}

function headerLine(model, width, theme) {
  const lanes = Array.isArray(model.lanes) ? model.lanes : []
  const active = lanes.filter((lane) => lane.state === "active").length
  const queued = lanes.reduce(
    (total, lane) => total + (lane.queuedAttemptIds?.length || (lane.state === "queued" ? 1 : 0)),
    0
  )
  return color(
    theme,
    "accent",
    truncateToWidth(`Subagents · ${active} active · ${queued} queued`, width)
  )
}

function layoutFor(width) {
  if (width >= 100) return { kind: "wide", rosterWidth: 32 }
  if (width >= 70) return { kind: "medium" }
  return { kind: "narrow" }
}

function listTranscriptGeometry(width) {
  const layout = layoutFor(width)
  return {
    width: layout.kind === "wide" ? Math.max(1, width - layout.rosterWidth - 2) : width,
    rows: layout.kind === "wide" ? 8 : layout.kind === "medium" ? 5 : 3,
  }
}

function laneSummary(lane) {
  const resumable = lane.resumable === true ? "resumable" : "not resumable"
  const queued = lane.queuedAttemptIds?.length ?? 0
  const name = laneName(lane)
  const childName = lane.childName && lane.childName !== name ? ` · name ${lane.childName}` : ""
  return `${name}${childName} · ${displayState(lane)} · attempt ${lane.attemptIds?.length ?? 1} · ${resumable} · queued ${queued}`
}

function selectedLane(model) {
  const lanes = Array.isArray(model?.lanes) ? model.lanes : []
  return lanes.find((lane) => lane.id === model?.selectedLaneId) ?? lanes[0]
}

function transcriptLinesFor(lane, model) {
  const byLane = model?.transcriptByLane?.[lane?.id]
  const transcript = byLane ?? model?.transcript ?? {}
  const lines = Array.isArray(transcript.lines) ? transcript.lines : []
  return lines.length > 0 ? lines : ["(no transcript entries available)"]
}

function wrappedTranscript(lane, model, width) {
  const wrapped = []
  for (const line of transcriptLinesFor(lane, model)) {
    for (const part of wrapToWidth(line, Math.max(1, width))) wrapped.push(part)
  }
  return wrapped
}

function transcriptPreview(model, lane, width, count, scroll = 0, follow = true) {
  const lines = wrappedTranscript(lane, model, width)
  const page = Math.max(1, count)
  const maxScroll = Math.max(0, lines.length - page)
  const start = follow ? maxScroll : Math.min(Math.max(0, scroll), maxScroll)
  return lines.slice(start, start + page)
}

/** Compact static output for /ps; no interactive hints or empty transcript pane. */
export function formatPlainRosterLines(model) {
  const lanes = Array.isArray(model?.lanes) ? model.lanes : []
  const active = lanes.filter((lane) => lane.state === "active").length
  const queued = lanes.reduce(
    (total, lane) => total + (lane.queuedAttemptIds?.length || (lane.state === "queued" ? 1 : 0)),
    0
  )
  const lines = [`Subagents · ${active} active · ${queued} queued`, "Roster"]
  if (lanes.length === 0) lines.push("No background subagents.")
  const nameWidth = Math.max(6, Math.min(16, ...lanes.map((lane) => displayWidth(laneName(lane)))))
  const stateWidth = Math.max(
    7,
    ...lanes.map((lane) => displayWidth(stateLabel(displayState(lane))))
  )
  const elapsedWidth = Math.max(
    3,
    ...lanes.map((lane) => displayWidth(`${lane.elapsedSeconds ?? 0}s`))
  )
  for (const lane of lanes) {
    const { glyph } = glyphFor(lane)
    const name = padPlain(truncateToWidth(laneName(lane), nameWidth), nameWidth)
    const state = padPlain(stateLabel(displayState(lane)), stateWidth)
    const elapsed = padPlain(`${lane.elapsedSeconds ?? 0}s`, elapsedWidth, "start")
    const activity = laneActivity(lane)
    lines.push(`${glyph} ${name}  ${state}  ${elapsed}${activity ? `  ${activity}` : ""}`)
  }
  return lines
}

/** Build the shared row model used by keyboard and mouse geometry. */
export function formatRosterLines(
  model,
  width,
  theme,
  { frame = 0, maxRows, scroll = 0, follow = true } = {}
) {
  const safeWidth = Math.max(1, Number(width) || 1)
  const layout = layoutFor(safeWidth)
  const lanes = Array.isArray(model.lanes) ? model.lanes : []
  const selected = selectedLane(model)
  const selectedId = selected?.id ?? model.selectedLaneId
  const lines = []
  const targets = []
  let transcriptStart
  let transcriptEnd
  const push = (line, target) => {
    lines.push(line)
    targets.push(target)
  }
  const rule = () => color(theme, "dim", "─".repeat(safeWidth))
  push(headerLine(model, safeWidth, theme), undefined)
  push(rule(), undefined)

  if (layout.kind === "wide") {
    const rosterWidth = layout.rosterWidth
    push(
      `${padAnsi(color(theme, "accent", "Roster"), rosterWidth)}${RESET}│ ${color(theme, "accent", "Transcript")}`,
      undefined
    )
    const preview = selected
      ? transcriptPreview(
          model,
          selected,
          listTranscriptGeometry(safeWidth).width,
          listTranscriptGeometry(safeWidth).rows,
          scroll,
          follow
        )
      : []
    transcriptStart = 3
    transcriptEnd = transcriptStart + Math.max(0, preview.length - 1)
    const rowCount = Math.max(lanes.length, preview.length, 1)
    for (let index = 0; index < rowCount; index += 1) {
      const lane = lanes[index]
      const left = lane
        ? laneRow(lane, rosterWidth, lane.id === selectedId, theme, frame, 12)
        : index === 0 && lanes.length === 0
          ? color(theme, "dim", "No background subagents.")
          : ""
      const right = preview[index] ?? ""
      push(`${padAnsi(left, rosterWidth)}${RESET}│ ${right}`, lane?.id)
    }
  } else {
    push(color(theme, "accent", "Roster"), undefined)
    if (lanes.length === 0)
      push(color(theme, "dim", truncateToWidth("No background subagents.", safeWidth)), undefined)
    for (const lane of lanes) {
      push(
        laneRow(
          lane,
          safeWidth,
          lane.id === selectedId,
          theme,
          frame,
          layout.kind === "medium" ? 18 : 20
        ),
        lane.id
      )
    }
    if (selected) {
      push(rule(), undefined)
      transcriptStart = lines.length
      push(
        color(theme, "accent", truncateToWidth(`Transcript · ${laneName(selected)}`, safeWidth)),
        undefined
      )
      const preview = transcriptPreview(
        model,
        selected,
        safeWidth,
        listTranscriptGeometry(safeWidth).rows,
        scroll,
        follow
      )
      transcriptEnd = lines.length + Math.max(0, preview.length - 1)
      for (const line of preview) push(line, undefined)
    }
  }

  push(rule(), undefined)
  push(
    color(
      theme,
      "dim",
      truncateToWidth(
        safeWidth < 60
          ? "↑/↓ · c cancel · esc close"
          : "↑/↓ select · enter details · c cancel · esc close",
        safeWidth
      )
    ),
    undefined
  )

  if (Number.isFinite(maxRows) && maxRows > 0 && lines.length > maxRows) {
    const footer = lines.slice(-2)
    const footerTargets = targets.slice(-2)
    const body = lines.slice(0, -2)
    const bodyTargets = targets.slice(0, -2)
    const bodyBudget = Math.max(0, maxRows - 3)
    const hidden = Math.max(0, body.length - bodyBudget)
    return {
      lines: [
        ...body.slice(0, bodyBudget),
        ...(maxRows >= 3 ? [truncateToWidth(`+${hidden} more`, safeWidth)] : []),
        ...footer,
      ].slice(0, maxRows),
      targets: [
        ...bodyTargets.slice(0, bodyBudget),
        ...(maxRows >= 3 ? [undefined] : []),
        ...footerTargets,
      ].slice(0, maxRows),
      selectedId,
      transcriptStart,
      transcriptEnd,
      rosterWidth: layout.kind === "wide" ? layout.rosterWidth : safeWidth,
    }
  }
  return {
    lines,
    targets,
    selectedId,
    transcriptStart,
    transcriptEnd,
    rosterWidth: layout.kind === "wide" ? layout.rosterWidth : safeWidth,
  }
}

function detailLines(model, width, theme, { scroll = 0, follow = true, rows = 12 } = {}) {
  const lane = selectedLane(model)
  if (!lane) return [color(theme, "dim", "No background subagents.")]
  const lines = [
    color(theme, "accent", truncateToWidth(laneSummary(lane), width)),
    color(theme, "dim", "─".repeat(Math.max(1, width))),
  ]
  const entries = wrappedTranscript(lane, model, width)
  const page = Math.max(2, rows)
  const maxScroll = Math.max(0, entries.length - page)
  const start = follow ? maxScroll : Math.min(Math.max(0, scroll), maxScroll)
  lines.push(...entries.slice(start, start + page))
  lines.push(color(theme, "dim", "─".repeat(Math.max(1, width))))
  lines.push(
    color(
      theme,
      "dim",
      truncateToWidth(
        width < 60
          ? "PgUp/PgDn · c cancel · esc back"
          : "↑/↓ select · PgUp/PgDn scroll · tab focus · c cancel · esc back",
        width
      )
    )
  )
  return lines
}

export function formatAgentDetails(model, width = 80, theme, options = {}) {
  return detailLines(model, width, theme, options)
}

function shortAttempt(id) {
  const value = String(id ?? "")
  return value.length > 8 ? value.slice(0, 8) : value
}

export function createAgentsComponent({
  tui,
  theme,
  keybindings,
  done,
  getModel,
  onCancel,
  onSelectionChange,
  initialLaneId,
}) {
  let disposed = false
  let mode = "list"
  let selectedIndex = 0
  let selectionInitialized = false
  let focus = "roster"
  let follow = true
  let scroll = 0
  let pressedLaneId
  let cancelTarget
  let cancelChoices = {}
  let cancelInFlight = false
  let cachedWidth
  let cachedModel
  let lineTargets = []
  let geometry = {}

  const selectedLane = () => {
    const lanes = cachedModel?.lanes ?? []
    return lanes[selectedIndex] ?? lanes[0]
  }
  const selectedId = () => selectedLane()?.id ?? initialLaneId
  const model = () => {
    const next = getModel?.(selectedId()) ?? { lanes: [] }
    cachedModel = next
    if (!selectionInitialized) {
      const index = (next.lanes ?? []).findIndex((lane) => lane.id === next.selectedLaneId)
      if (index >= 0) selectedIndex = index
      selectionInitialized = true
    }
    return next
  }
  const requestRender = () => {
    try {
      tui?.requestRender?.()
    } catch {
      // Rendering never affects the board.
    }
  }
  const selectionChanged = () => {
    follow = true
    scroll = 0
    try {
      onSelectionChange?.(selectedId())
    } catch {
      // Prefetch is optional; selection remains local and usable.
    }
  }
  const close = (value) => {
    if (disposed) return
    disposed = true
    done?.(value)
  }

  function targetFor(lane, queueState) {
    const attemptId =
      queueState === "active"
        ? lane.activeAttemptId
        : (lane.queuedAttemptIds?.[0] ?? lane.latestJobId)
    if (!attemptId) return undefined
    return {
      attemptId,
      laneId: lane.id,
      laneName: laneName(lane),
      executionState:
        queueState === "active" ? (lane.activeExecutionState ?? lane.executionState) : "running",
      queueState,
    }
  }

  function confirmCancel() {
    if (!cachedModel) model()
    const lane = selectedLane()
    if (!lane) return
    cancelChoices = {
      ...(lane.activeAttemptId ? { active: targetFor(lane, "active") } : {}),
      ...(lane.state === "queued" ||
      lane.executionState === "queued" ||
      lane.queuedAttemptIds?.length
        ? { queued: targetFor(lane, "queued") }
        : {}),
    }
    cancelTarget = cancelChoices.active ?? cancelChoices.queued
    if (!cancelTarget) return
    mode = "confirm-cancel"
    requestRender()
  }

  async function acceptCancel() {
    if (!cancelTarget || cancelInFlight) return
    cancelInFlight = true
    const target = cancelTarget
    try {
      const result = await onCancel?.(target)
      if (result?.accepted === false || result?.executionState === "stale") {
        cancelTarget = undefined
        cancelChoices = {}
        mode = "detail"
        requestRender()
        return
      }
      cancelTarget = undefined
      cancelChoices = {}
      mode = "detail"
      requestRender()
    } finally {
      cancelInFlight = false
    }
  }

  function pageSize() {
    return Math.max(3, Number(tui?.terminal?.rows ?? 12) - 6)
  }

  function scrollTranscript(delta, page = false) {
    const lane = selectedLane()
    const geometry =
      mode === "detail"
        ? { width: cachedWidth ?? 80, rows: pageSize() }
        : listTranscriptGeometry(cachedWidth ?? 80)
    const entries = wrappedTranscript(lane, cachedModel ?? {}, geometry.width)
    const amount = page ? geometry.rows : 1
    const maxScroll = Math.max(0, entries.length - geometry.rows)
    const base = follow ? maxScroll : scroll
    if (delta < 0) {
      follow = false
      scroll = Math.max(0, base - amount)
    } else {
      scroll = Math.min(maxScroll, base + amount)
      follow = scroll >= maxScroll
    }
    requestRender()
  }

  function moveSelection(delta) {
    const lanes = cachedModel?.lanes ?? []
    if (lanes.length === 0) return
    selectedIndex = Math.max(0, Math.min(lanes.length - 1, selectedIndex + delta))
    selectionChanged()
    requestRender()
  }

  const component = {
    capturesViewportInput: true,

    render(width) {
      if (disposed) return []
      cachedWidth = width
      const next = model()
      cachedModel = next
      const selected = selectedLane()
      const index = (next.lanes ?? []).findIndex((lane) => lane.id === selected?.id)
      if (index >= 0) selectedIndex = index
      const modelWithSelection = { ...next, selectedLaneId: selectedId() }
      if (mode === "confirm-cancel" && cancelTarget) {
        const choiceLines = Object.entries(cancelChoices).map(([key, target]) =>
          color(
            theme,
            "dim",
            truncateToWidth(
              `${key === "active" ? "a" : "q"} ${key} attempt ${shortAttempt(target.attemptId)}`,
              width
            )
          )
        )
        return [
          color(theme, "warning", truncateToWidth(`Cancel ${cancelTarget.laneName}?`, width)),
          ...choiceLines,
          color(
            theme,
            "dim",
            truncateToWidth(
              `Selected: ${cancelTarget.queueState} · y confirm · n keep running`,
              width
            )
          ),
        ]
      }
      if (mode === "detail") {
        lineTargets = []
        return detailLines(modelWithSelection, width, theme, {
          scroll,
          follow,
          rows: pageSize(),
        })
      }
      const rows = Number(tui?.terminal?.rows)
      const rendered = formatRosterLines(modelWithSelection, width, theme, {
        frame: next.frame ?? 0,
        scroll,
        follow,
        ...(Number.isFinite(rows) ? { maxRows: Math.max(8, rows - 2) } : {}),
      })
      lineTargets = rendered.targets
      geometry = rendered
      return rendered.lines
    },

    handleInput(data) {
      if (disposed) return
      const text = String(data ?? "")
      const cancel =
        matchesKey(keybindings, data, "tui.select.cancel") || text === "\u001b" || text === "\u0003"
      if (cancel) {
        if (mode === "confirm-cancel") {
          cancelTarget = undefined
          cancelChoices = {}
          mode = "detail"
          requestRender()
        } else if (mode === "detail") {
          mode = "list"
          focus = "roster"
          requestRender()
        } else if (focus === "transcript") {
          focus = "roster"
          requestRender()
        } else {
          close()
        }
        return
      }
      if (mode === "confirm-cancel") {
        if (text === "a" || text === "A") {
          if (cancelChoices.active) cancelTarget = cancelChoices.active
          requestRender()
        } else if (text === "q" || text === "Q") {
          if (cancelChoices.queued) cancelTarget = cancelChoices.queued
          requestRender()
        } else if (text === "y" || text === "Y") {
          void acceptCancel()
        } else if (text === "n" || text === "N") {
          cancelTarget = undefined
          cancelChoices = {}
          mode = "detail"
          requestRender()
        }
        return
      }

      const up =
        matchesKey(keybindings, data, "tui.select.up") || text === "\u001b[A" || text === "k"
      const down =
        matchesKey(keybindings, data, "tui.select.down") || text === "\u001b[B" || text === "j"
      const pageUp = matchesKey(keybindings, data, "tui.select.pageUp") || text === "\u001b[5~"
      const pageDown = matchesKey(keybindings, data, "tui.select.pageDown") || text === "\u001b[6~"
      const confirm =
        matchesKey(keybindings, data, "tui.select.confirm") || text === "\r" || text === "\n"
      if (up || down) {
        if (focus === "transcript") scrollTranscript(up ? -1 : 1)
        else moveSelection(up ? -1 : 1)
        return
      }
      if (pageUp || pageDown) {
        scrollTranscript(pageUp ? -1 : 1, true)
        return
      }
      if (text === "\t") {
        focus = focus === "roster" ? "transcript" : "roster"
        requestRender()
        return
      }
      if (confirm) {
        if (mode === "list") {
          mode = "detail"
          focus = "transcript"
        } else {
          focus = focus === "roster" ? "transcript" : "roster"
        }
        requestRender()
        return
      }
      if (text === "f" || text === "F") {
        follow = !follow
        if (!follow) scroll = 0
        requestRender()
        return
      }
      if (text === "c" || text === "C") confirmCancel()
    },

    handleMouse(event) {
      if (disposed) return undefined
      if (event.button !== undefined && event.button !== "left" && event.type !== "wheel")
        return undefined
      const transcriptPoint = () => {
        if (mode === "detail") return true
        if ((cachedWidth ?? 0) >= 100) {
          return (
            event.x >= (geometry.rosterWidth ?? 32) + 2 &&
            event.y >= (geometry.transcriptStart ?? 3) &&
            event.y <= (geometry.transcriptEnd ?? 3)
          )
        }
        return (
          event.y >= (geometry.transcriptStart ?? Number.POSITIVE_INFINITY) &&
          event.y <= (geometry.transcriptEnd ?? -1)
        )
      }
      if (event.type === "wheel") {
        if (!transcriptPoint()) return undefined
        scrollTranscript(event.wheelDelta < 0 ? -3 : 3)
        return { handled: true, render: true }
      }
      if (event.type === "drag") {
        pressedLaneId = undefined
        return { handled: true, render: false }
      }
      if (transcriptPoint()) {
        focus = "transcript"
        pressedLaneId = undefined
        requestRender()
        return { handled: true, render: true }
      }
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
        const index = (cachedModel?.lanes ?? []).findIndex((lane) => lane.id === laneId)
        if (index >= 0) {
          selectedIndex = index
          selectionChanged()
        }
        mode = "detail"
        focus = "transcript"
        requestRender()
        return { handled: true, render: true }
      }
      return undefined
    },

    close,
    dispose() {
      disposed = true
      cancelTarget = undefined
      cancelChoices = {}
      pressedLaneId = undefined
    },
  }

  function matchesKey(bindings, data, action) {
    try {
      return typeof bindings?.matches === "function" && bindings.matches(data, action)
    } catch {
      return false
    }
  }

  return component
}
