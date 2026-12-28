import { displayWidth, stateGlyph, stateLabel, truncateToWidth, wrapToWidth } from "./viewer.js"

const PREVIEW_ROWS = 8
const EXPANDED_ROWS = 40
const PREVIEW_TEXT_LINES = 8
const EXPANDED_TEXT_LINES = 160
const FAILURE_DIGEST_LINES = 10

function color(theme, token, text) {
  try {
    return typeof theme?.fg === "function" ? theme.fg(token, text) : String(text ?? "")
  } catch {
    return String(text ?? "")
  }
}

function bold(theme, text) {
  try {
    return typeof theme?.bold === "function" ? theme.bold(text) : String(text ?? "")
  } catch {
    return String(text ?? "")
  }
}

function oneLine(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

function padEnd(text, width) {
  const value = String(text ?? "")
  return `${value}${" ".repeat(Math.max(0, width - displayWidth(value)))}`
}

function padStart(text, width) {
  const value = String(text ?? "")
  return `${" ".repeat(Math.max(0, width - displayWidth(value)))}${value}`
}

/** Wrap prose at word boundaries while still splitting unbroken wide tokens. */
function wrapWordsToWidth(value, width) {
  const limit = Math.max(1, Math.trunc(width))
  const lines = []
  for (const rawLine of String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    if (rawLine.length === 0) {
      lines.push("")
      continue
    }
    let current = ""
    for (const word of rawLine.split(" ")) {
      if (displayWidth(word) > limit) {
        if (current !== "") {
          lines.push(current)
          current = ""
        }
        for (const part of wrapToWidth(word, limit)) lines.push(part)
        continue
      }
      const candidate = current === "" ? word : `${current} ${word}`
      if (displayWidth(candidate) > limit) {
        if (current !== "") lines.push(current)
        current = word
      } else {
        current = candidate
      }
    }
    if (current !== "" || wordsEmpty(rawLine)) lines.push(current)
  }
  return lines
}

function wordsEmpty(line) {
  return String(line ?? "").length === 0
}

function plainContent(result) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  return blocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
}

export function linesComponent(build) {
  let disposed = false
  return {
    render(width) {
      if (disposed) return []
      const safeWidth = Math.max(1, Math.trunc(Number(width) || 1))
      return build(safeWidth)
    },
    invalidate() {},
    dispose() {
      disposed = true
    },
  }
}

function expandHint(context, label = "to expand") {
  try {
    if (typeof context?.keyHint === "function") {
      const value = context.keyHint("app.tools.expand", label)
      if (typeof value === "string" && value.length > 0) return value
    }
  } catch {
    // Fall back to a literal hint outside the interactive host.
  }
  return `ctrl+o ${label}`
}

function hintLine(text, width, theme, token = "dim") {
  return color(theme, token, truncateToWidth(`└ ${oneLine(text)}`, width))
}

export function summarizeToolArgs(name, args = {}) {
  const safe = args && typeof args === "object" ? args : {}
  switch (name) {
    case "wait_for_jobs": {
      const parts = []
      if (Array.isArray(safe.jobIds)) {
        parts.push(safe.jobIds.length > 0 ? safe.jobIds.map(String).join(", ") : "no jobs")
      } else {
        parts.push("all active")
      }
      if (Number.isFinite(safe.timeoutMs)) {
        parts.push(`${Math.max(1, Math.round(safe.timeoutMs / 1000))}s`)
      }
      return parts.join(" · ")
    }
    case "subagent":
    case "subagent_fork": {
      const parts = []
      if (safe.description !== undefined && String(safe.description).trim() !== "") {
        parts.push(oneLine(safe.description))
      }
      if (safe.name && String(safe.name) !== String(safe.description ?? "")) {
        parts.push(`name ${oneLine(safe.name)}`)
      }
      return parts.join(" · ")
    }
    case "send_message": {
      const message = oneLine(safe.message)
      const preview = displayWidth(message) > 56 ? truncateToWidth(message, 56) : message
      return [safe.agent ? oneLine(safe.agent) : "", preview ? `"${preview}"` : ""]
        .filter(Boolean)
        .join(" · ")
    }
    case "cancel_task":
      return safe.jobId ? oneLine(safe.jobId) : ""
    case "read_artifact":
      return safe.artifactId ? oneLine(safe.artifactId) : ""
    case "subagent_log": {
      const parts = [safe.jobId ? oneLine(safe.jobId) : ""]
      if (Number.isFinite(safe.tail)) parts.push(`tail ${safe.tail}`)
      if (Array.isArray(safe.kinds) && safe.kinds.length > 0) parts.push(safe.kinds.join(","))
      return parts.filter(Boolean).join(" · ")
    }
    default:
      return ""
  }
}

function renderCallLines(name, args, context, width, theme) {
  const glyph = color(theme, "accent", "●")
  const label = color(theme, "toolTitle", bold(theme, name))
  const prefixPlain = `● ${name}`
  if (displayWidth(prefixPlain) >= width) {
    return [color(theme, "toolTitle", bold(theme, truncateToWidth(prefixPlain, width)))]
  }
  const summary = context?.argsComplete === false ? "" : summarizeToolArgs(name, args)
  if (!summary) return [`${glyph} ${label}`]
  const available = width - displayWidth(prefixPlain) - 1
  if (available < 4) return [`${glyph} ${label}`]
  const suffix = truncateToWidth(`(${summary})`, available)
  return [`${glyph} ${label} ${color(theme, "dim", suffix)}`]
}

export function toolCallRenderer(name) {
  return (args, theme, context) =>
    linesComponent((width) => renderCallLines(name, args ?? {}, context, width, theme))
}

function renderError(result, width, theme) {
  const text = plainContent(result).trim() || "Tool failed"
  if (width < 4) return [color(theme, "error", truncateToWidth(oneLine(text), width))]
  const lines = []
  let first = true
  for (const raw of text.split("\n")) {
    const parts = wrapWordsToWidth(raw, Math.max(1, width - 2))
    for (const part of parts) {
      if (first) {
        lines.push(
          `${color(theme, "error", "●")} ${color(theme, "error", truncateToWidth(part, Math.max(1, width - 2)))}`
        )
        first = false
      } else {
        lines.push(`  ${color(theme, "error", part)}`)
      }
    }
  }
  return lines
}

function renderContentBlock(
  text,
  width,
  theme,
  { expanded, previewLines = PREVIEW_TEXT_LINES, expandedLines = EXPANDED_TEXT_LINES }
) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n")
  const rawLines = source.split("\n")
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop()
  const limit = expanded
    ? Math.min(rawLines.length, expandedLines)
    : Math.min(rawLines.length, previewLines)
  const lines = []
  if (limit === 0) return { lines: [color(theme, "dim", "  (empty)")], hidden: 0 }
  for (let index = 0; index < limit; index += 1) {
    const raw = rawLines[index] ?? ""
    if (expanded) {
      for (const part of wrapWordsToWidth(raw, Math.max(1, width - 2))) {
        lines.push(`  ${color(theme, "toolOutput", part)}`)
      }
    } else {
      const clipped =
        displayWidth(raw) > width - 2 ? truncateToWidth(raw, Math.max(1, width - 2)) : raw
      lines.push(`  ${color(theme, "toolOutput", clipped)}`)
    }
  }
  return { lines, hidden: rawLines.length - limit }
}

function jobColumns(rows, width) {
  const elapsedStrings = rows.map((row) => `${row.elapsedSeconds ?? 0}s`)
  const elapsedWidth = Math.min(
    6,
    Math.max(3, ...elapsedStrings.map((value) => displayWidth(value)))
  )
  const longestName = Math.max(1, ...rows.map((row) => displayWidth(String(row.alias ?? "job"))))
  let nameWidth = Math.min(14, Math.max(4, longestName))
  let showState = width >= 44
  const stateWidthFor = () =>
    Math.max(7, ...rows.map((row) => displayWidth(stateLabel(row.executionState))))
  let stateWidth = showState ? stateWidthFor() : 0
  const overheadFor = () => 2 + nameWidth + 2 + (showState ? stateWidth + 2 : 0) + elapsedWidth + 2
  if (showState && overheadFor() + 8 > width) {
    showState = false
    stateWidth = 0
  }
  if (overheadFor() + 8 > width) {
    const fixed = 2 + 2 + elapsedWidth + 2 + 8
    nameWidth = Math.max(1, width - fixed)
  }
  return {
    showState,
    nameWidth,
    stateWidth,
    elapsedWidth,
    activityWidth: Math.max(0, width - overheadFor()),
  }
}

function activityFor(row) {
  return oneLine(row.activity ?? "")
}

function jobRowLines(row, columns, width, theme, { frame, expanded }) {
  const { glyph, token } = stateGlyph(row.executionState, frame)
  const name = padEnd(
    truncateToWidth(String(row.alias ?? "job"), columns.nameWidth),
    columns.nameWidth
  )
  const state = columns.showState ? padEnd(stateLabel(row.executionState), columns.stateWidth) : ""
  const elapsed = padStart(`${row.elapsedSeconds ?? 0}s`, columns.elapsedWidth)
  const prefixPlainWidth = width - columns.activityWidth
  const activityText = activityFor(row)
  const activityWidth = columns.activityWidth
  const activityParts =
    activityWidth >= 4 && activityText.length > 0
      ? expanded
        ? wrapWordsToWidth(activityText, activityWidth)
        : [truncateToWidth(activityText, activityWidth)]
      : []
  const prefix = `${color(theme, token, glyph)} ${color(theme, "toolOutput", name)}  ${
    columns.showState ? `${color(theme, token, state)}  ` : ""
  }${color(theme, "dim", elapsed)}`
  const lines = []
  if (activityParts.length === 0) {
    lines.push(prefix)
  } else {
    lines.push(
      `${prefix}  ${color(theme, "toolOutput", truncateToWidth(activityParts[0], activityWidth))}`
    )
    for (let index = 1; index < activityParts.length; index += 1) {
      lines.push(
        `${" ".repeat(Math.max(0, prefixPlainWidth))}${color(
          theme,
          "toolOutput",
          truncateToWidth(activityParts[index], activityWidth)
        )}`
      )
    }
  }
  if (expanded && row.failureDigest) {
    lines.push(color(theme, "dim", truncateToWidth("  failure trace:", width)))
    const digestLines = String(row.failureDigest).replace(/\r\n?/g, "\n").split("\n")
    for (const raw of digestLines.slice(0, FAILURE_DIGEST_LINES)) {
      for (const part of wrapWordsToWidth(raw, Math.max(1, width - 4))) {
        lines.push(`    ${color(theme, "dim", part)}`)
      }
    }
    if (digestLines.length > FAILURE_DIGEST_LINES) {
      lines.push(color(theme, "dim", truncateToWidth("    … failure trace truncated", width)))
    }
  }
  if (expanded && row.extraLines) {
    for (const extra of row.extraLines) {
      for (const part of wrapWordsToWidth(extra, Math.max(1, width - 2))) {
        lines.push(`  ${color(theme, extra.startsWith("error:") ? "error" : "dim", part)}`)
      }
    }
  }
  return lines
}

function jobTableLines(
  rows,
  width,
  theme,
  { frame = 0, expanded = false, context, previewRows = PREVIEW_ROWS, expandedRows = EXPANDED_ROWS }
) {
  if (rows.length === 0) return { lines: [], truncated: false }
  const columns = jobColumns(rows, width)
  const limit = expanded ? Math.min(rows.length, expandedRows) : Math.min(rows.length, previewRows)
  const lines = []
  let truncatedActivity = false
  for (let index = 0; index < limit; index += 1) {
    const row = rows[index]
    const text = activityFor(row)
    if (!expanded && displayWidth(text) > Math.max(4, columns.activityWidth)) {
      truncatedActivity = true
    }
    lines.push(...jobRowLines(row, columns, width, theme, { frame, expanded }))
  }
  const hiddenRows = rows.length - limit
  const truncated =
    hiddenRows > 0 || truncatedActivity || (!expanded && rows.some((row) => row.failureDigest))
  if (hiddenRows > 0) {
    lines.push(
      hintLine(
        expanded
          ? `+${hiddenRows} more rows not shown`
          : `+${hiddenRows} more · ${expandHint(context)}`,
        width,
        theme
      )
    )
  } else if (truncated && !expanded) {
    lines.push(hintLine(expandHint(context), width, theme))
  }
  return { lines, truncated }
}

function waitSummary(details, theme) {
  const jobs = Array.isArray(details.jobs) ? details.jobs : []
  const observed = Number.isFinite(details.observedAttemptCount)
    ? details.observedAttemptCount
    : jobs.length
  const active = Number.isFinite(details.activeAttemptCount)
    ? details.activeAttemptCount
    : jobs.filter((job) => ["running", "cancelling", "queued"].includes(job.executionState)).length
  const finished = Math.max(0, observed - active)
  const elapsed = Math.max(0, Math.floor(Number(details.elapsedSeconds) || 0))
  const timeout = Number(details.timeoutSeconds)
  const timeoutLabel =
    Number.isFinite(timeout) && timeout > 0 ? `${Math.round(timeout)}s` : undefined
  const reason = details.reason

  if (details.waiting === true || reason === "waiting" || reason === undefined) {
    const { glyph, token } = stateGlyph("running", elapsed)
    const label = color(theme, token, "Waiting")
    const counts = ` · ${active} active · ${finished} finished · ${elapsed}s${
      timeoutLabel ? ` of ${timeoutLabel}` : ""
    }`
    return {
      header: `${color(theme, token, glyph)} ${label}${color(theme, "dim", counts)}`,
      hints: ["esc stops waiting; jobs continue"],
    }
  }
  if (reason === "settled") {
    const failed = jobs.filter((job) =>
      ["failed", "cancelled", "interrupted"].includes(job.executionState)
    ).length
    const completed = jobs.filter((job) => job.executionState === "completed").length
    const counts = []
    if (completed > 0) counts.push(`${completed} completed`)
    if (failed > 0) counts.push(`${failed} failed`)
    if (counts.length === 0) counts.push(`${observed} job${observed === 1 ? "" : "s"}`)
    const { glyph, token } = stateGlyph("completed")
    return {
      header: `${color(theme, token, glyph)} ${color(theme, token, "Settled")} ${color(
        theme,
        "dim",
        `· ${counts.join(" · ")}`
      )}`,
      hints: ["results arrive in the Board note"],
    }
  }
  if (reason === "timeout") {
    const { glyph, token } = stateGlyph("failed")
    return {
      header: `${color(theme, token, glyph)} ${color(theme, token, "Timeout")} ${color(
        theme,
        "dim",
        `· ${active} still running`
      )}`,
      hints: ["call wait_for_jobs again or use parallel_status"],
    }
  }
  if (reason === "aborted") {
    const { glyph, token } = stateGlyph("cancelled")
    return {
      header: `${color(theme, token, glyph)} ${color(theme, token, "Stopped waiting")} ${color(
        theme,
        "dim",
        "· jobs continue"
      )}`,
      hints: ["no cancellation was sent"],
    }
  }
  if (reason === "no-active") {
    const pending = Array.isArray(details.pendingOutcomes) ? details.pendingOutcomes.length : 0
    const { glyph } = stateGlyph("queued")
    return {
      header: `${color(theme, "dim", glyph)} ${color(theme, "dim", "No active jobs")}${
        pending > 0
          ? color(theme, "dim", ` · ${pending} pending outcome${pending === 1 ? "" : "s"}`)
          : ""
      }`,
      hints: pending > 0 ? ["results arrive in the Board note"] : [],
    }
  }
  return {
    header: `${color(theme, "error", "●")} ${color(theme, "error", "Wait failed")}`,
    hints: [],
  }
}

function renderWaitLines(result, options, context, width, theme) {
  const details = result?.details
  if (!details || details.reason === "invalid-jobs") {
    return renderError(result, width, theme)
  }
  const expanded = options?.expanded === true
  const summary = waitSummary(details, theme)
  const lines = [summary.header]
  const jobs = Array.isArray(details.jobs) ? details.jobs : []
  const changedAware = jobs.some(
    (job) => job && Object.prototype.hasOwnProperty.call(job, "changed")
  )
  let visibleJobs = jobs
  if (changedAware && !expanded) {
    const changed = jobs.filter((job) => job.changed === true)
    const waiting = details.waiting === true || details.reason === "waiting"
    visibleJobs = changed.length > 0 || waiting ? changed : jobs
  }
  let tableTruncated = false
  if (visibleJobs.length > 0) {
    const table = jobTableLines(visibleJobs, width, theme, {
      frame: details.elapsedSeconds ?? 0,
      expanded,
      context,
    })
    tableTruncated = table.truncated
    lines.push(...table.lines)
  }
  for (const hint of summary.hints) lines.push(hintLine(hint, width, theme))
  const hiddenUnchanged = jobs.length - visibleJobs.length
  if (!expanded && hiddenUnchanged > 0) {
    const label = `${hiddenUnchanged} unchanged lane${hiddenUnchanged === 1 ? "" : "s"}`
    lines.push(
      hintLine(
        tableTruncated ? label : `${label} · ${expandHint(context, "for all lanes")}`,
        width,
        theme
      )
    )
  }
  if (details.persistence === "isolated") {
    lines.push(hintLine("isolated board · results are previews only", width, theme))
  }
  if (Number(details.omittedAttemptCount) > 0) {
    lines.push(
      hintLine(`${details.omittedAttemptCount} older attempts omitted · /ps`, width, theme)
    )
  }
  return lines
}

function renderSubagentLines(name, result, width, theme) {
  const details = result?.details
  if (!details || details.jobId === undefined) return renderError(result, width, theme)
  const action = name === "subagent_fork" ? "Forked" : "Started"
  const state = details.executionState ?? "running"
  const { glyph, token } = stateGlyph(state)
  const alias = details.alias ?? details.childName ?? "lane"
  const lines = [
    `${color(theme, token, glyph)} ${color(theme, "success", action)} ${color(
      theme,
      "toolOutput",
      alias
    )} ${color(theme, "dim", `· ${stateLabel(state)}`)}`,
    hintLine("wait_for_jobs to join · /agents to inspect", width, theme),
  ]
  if (name === "subagent_fork") {
    lines.push(hintLine("inherits completed parent turns only", width, theme))
  }
  if (details.persistence === "isolated") {
    lines.push(hintLine("isolated board · results are previews only", width, theme))
  }
  return lines
}

function renderSendMessageLines(result, width, theme) {
  const details = result?.details
  if (!details || details.jobId === undefined) return renderError(result, width, theme)
  const alias = details.alias ?? "lane"
  const state = details.executionState ?? "running"
  const { glyph, token } = stateGlyph(state)
  const delivery = details.delivery ?? "queued"
  return [
    `${color(theme, token, glyph)} ${color(theme, "success", "Accepted follow-up")} ${color(
      theme,
      "toolOutput",
      alias
    )} ${color(theme, "dim", `· ${delivery} · ${stateLabel(state)}`)}`,
    hintLine("same child session · wait_for_jobs to join", width, theme),
  ]
}

function renderCancelLines(result, contentText, width, theme) {
  const details = result?.details
  if (!details || details.jobId === undefined) {
    if (contentText.trim() !== "") return renderError(result, width, theme)
    return renderError(result, width, theme)
  }
  const state = details.executionState ?? "unknown"
  const { glyph, token } = stateGlyph(state)
  const alias = details.alias ?? details.jobId
  const hints = {
    cancelling: ["becomes cancelled only after the child process exits"],
    running: ["no safe cancellation path · no signal sent"],
    completed: ["already finished · no cancellation signal was sent"],
    failed: ["already finished · no cancellation signal was sent"],
    cancelled: ["already finished · no cancellation signal was sent"],
    interrupted: ["already finished · no cancellation signal was sent"],
  }
  const lines = [
    `${color(theme, token, glyph)} ${color(theme, "toolOutput", alias)} ${color(
      theme,
      "dim",
      `· ${stateLabel(state)}`
    )}`,
  ]
  for (const hint of hints[state] ?? ["no cancellation signal was sent"]) {
    lines.push(hintLine(hint, width, theme))
  }
  return lines
}

function renderArtifactLines(result, contentText, options, context, width, theme) {
  const details = result?.details
  if (!details || !details.artifact) {
    return renderError(result, width, theme)
  }
  const artifact = details.artifact
  const start = Number.isFinite(details.offsetBytes) ? details.offsetBytes : 0
  const end = Number.isFinite(details.nextOffsetBytes) ? details.nextOffsetBytes : start
  const meta = [artifact.mediaType, `${start}–${end}`, details.eof ? "eof" : ""]
    .filter(Boolean)
    .join(" · ")
  const lines = [
    `${color(theme, "success", "●")} ${color(theme, "success", "Artifact")} ${color(
      theme,
      "dim",
      `· ${meta}`
    )}`,
  ]
  const block = renderContentBlock(contentText, width, theme, {
    expanded: options?.expanded === true,
  })
  lines.push(...block.lines)
  if (block.hidden > 0) {
    lines.push(
      hintLine(
        options?.expanded === true
          ? `+${block.hidden} more lines not shown`
          : `+${block.hidden} more lines · ${expandHint(context)}`,
        width,
        theme
      )
    )
  }
  return lines
}

function renderLogLines(result, contentText, options, context, width, theme) {
  const details = result?.details
  if (!details || details.jobId === undefined) return renderError(result, width, theme)
  const alias = details.alias ?? details.jobId
  if (details.available === false) {
    return [
      `${color(theme, "dim", "●")} ${color(theme, "dim", `No transcript available · ${alias}`)}`,
      hintLine(details.reason ?? "transcript is unavailable", width, theme),
    ]
  }
  const meta = [
    details.source ? String(details.source) : "",
    Number.isFinite(details.entries) ? `${details.entries} entries` : "",
    details.truncated === true ? "truncated" : "",
  ]
    .filter(Boolean)
    .join(" · ")
  const lines = [
    `${color(theme, "accent", "●")} ${color(theme, "accent", "Transcript")} ${color(
      theme,
      "dim",
      meta ? `· ${meta}` : ""
    )}`,
  ]
  const block = renderContentBlock(contentText, width, theme, {
    expanded: options?.expanded === true,
  })
  lines.push(...block.lines)
  if (block.hidden > 0) {
    lines.push(
      hintLine(
        options?.expanded === true
          ? `+${block.hidden} more lines not shown`
          : `+${block.hidden} more lines · ${expandHint(context)}`,
        width,
        theme
      )
    )
  } else if (details.hasMore === true && options?.expanded !== true) {
    lines.push(hintLine(`earlier entries exist · ${expandHint(context)}`, width, theme))
  }
  return lines
}

function renderParallelStatusLines(result, options, context, width, theme) {
  const details = result?.details
  if (!details || !Array.isArray(details.tasks)) {
    return renderError(result, width, theme)
  }
  const tasks = details.tasks
  if (tasks.length === 0) {
    return [`${color(theme, "dim", "●")} ${color(theme, "dim", "No background tasks")}`]
  }
  const expanded = options?.expanded === true
  const rows = tasks.map((task) => {
    const preview = oneLine(task.resultPreview ?? "")
    const activity = preview !== "" ? preview : oneLine(task.description ?? "")
    const extraLines = []
    if (task.notificationState) extraLines.push(`notification: ${task.notificationState}`)
    if (Array.isArray(task.artifacts) && task.artifacts.length > 0) {
      extraLines.push(`artifacts: ${task.artifacts.length}`)
    }
    if (task.projectionConflict) extraLines.push("projection conflict reported")
    if (task.error) extraLines.push(`error: ${task.error.message ?? task.error.code ?? "error"}`)
    return {
      alias: task.alias,
      executionState: task.executionState,
      elapsedSeconds: task.elapsedSeconds,
      activity,
      extraLines,
    }
  })
  const table = jobTableLines(rows, width, theme, {
    frame: 0,
    expanded,
    context,
  })
  const lines = [...table.lines]
  const running = tasks.filter((task) =>
    ["running", "cancelling"].includes(task.executionState)
  ).length
  const pending = Number.isFinite(details.pendingOutcomes)
    ? details.pendingOutcomes
    : tasks.filter((task) => task.notificationState === "pending").length
  const mode = details.persistence?.mode ?? details.persistence ?? "unknown"
  const footer = [
    `${tasks.length} job${tasks.length === 1 ? "" : "s"}`,
    `${running} running`,
    `${pending} pending outcome${pending === 1 ? "" : "s"}`,
    String(mode),
  ]
  lines.push(hintLine(footer.join(" · "), width, theme))
  if (details.persistence?.reason && expanded) {
    lines.push(hintLine(details.persistence.reason, width, theme))
  }
  return lines
}

export function renderToolResultLines(name, result, options, context, width, theme) {
  const contentText = plainContent(result)
  const isError = options?.isError === true || result?.isError === true || context?.isError === true
  if (isError) return renderError(result, width, theme)
  switch (name) {
    case "wait_for_jobs":
      return renderWaitLines(result, options, context, width, theme)
    case "subagent":
    case "subagent_fork":
      return renderSubagentLines(name, result, width, theme)
    case "send_message":
      return renderSendMessageLines(result, width, theme)
    case "cancel_task":
      return renderCancelLines(result, contentText, width, theme)
    case "parallel_status":
      return renderParallelStatusLines(result, options, context, width, theme)
    case "read_artifact":
      return renderArtifactLines(result, contentText, options, context, width, theme)
    case "subagent_log":
      return renderLogLines(result, contentText, options, context, width, theme)
    default: {
      const block = renderContentBlock(contentText, width, theme, {
        expanded: options?.expanded === true,
      })
      return block.lines
    }
  }
}

export function toolResultRenderer(name) {
  return (result, options, theme, context) =>
    linesComponent((width) => renderToolResultLines(name, result, options, context, width, theme))
}
