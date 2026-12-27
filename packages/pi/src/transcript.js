import { createHash } from "node:crypto"

import { tailGraphemes, truncateToWidth as truncateGraphemeWidth } from "./unicode.js"

export const TRANSCRIPT_SCHEMA_VERSION = 1
export const TRANSCRIPT_MEDIA_TYPE = "application/x-omagents-transcript+ndjson"
export const MAX_TRANSCRIPT_DOCUMENT_BYTES = 512 * 1024
export const TRANSCRIPT_META_MAX_BYTES = 4096
export const TRANSCRIPT_RECORD_BUDGET_BYTES =
  MAX_TRANSCRIPT_DOCUMENT_BYTES - TRANSCRIPT_META_MAX_BYTES
export const MAX_TRANSCRIPT_RECORDS = 1000
export const MAX_TRANSCRIPT_RECORD_BYTES = 16 * 1024
export const MAX_TRANSCRIPT_TEXT_BYTES = 8 * 1024
export const MAX_TRANSCRIPT_THINKING_BYTES = 2 * 1024
export const MAX_TRANSCRIPT_TOOL_ARGS_BYTES = 2 * 1024
export const MAX_TRANSCRIPT_TOOL_RESULT_BYTES = 4 * 1024
export const MAX_TRANSCRIPT_STDERR_BYTES = 2 * 1024
export const MAX_TRANSCRIPT_ERROR_BYTES = 1024
export const FAILURE_DIGEST_MAX_LINES = 10
export const FAILURE_DIGEST_MAX_BYTES = 1200
export const ACTIVITY_MAX_CHARS = 120

const ANSI_PATTERNS = [
  // OSC sequences (BEL or ST terminated), including unterminated tails.
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g,
  // DCS, SOS, PM, APC sequences.
  /\u001b[PX^_][^\u001b]*(?:\u001b\\)?/g,
  // CSI sequences with optional parameters/intermediates and final byte.
  /\u001b\[[0-?]*[ -/]*[@-~]?/g,
  // Two-byte escapes and stray ESC bytes.
  /\u001b[@-_]/g,
  /\u001b/g,
]
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  return Buffer.from(String(value ?? ""), "utf8")
}

/** Truncate one UTF-8 string to a byte budget without splitting a code point. */
export function truncateUtf8Bytes(value, maxBytes) {
  const text = String(value ?? "")
  const buffer = Buffer.from(text, "utf8")
  if (buffer.length <= maxBytes) {
    return { text, truncated: false, originalBytes: buffer.length }
  }
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let end = Math.max(0, maxBytes)
  let sliced = decoder.decode(buffer.subarray(0, end))
  // Drop a trailing replacement character from a split multi-byte sequence.
  if (sliced.endsWith("\ufffd")) sliced = sliced.slice(0, -1)
  return { text: sliced, truncated: true, originalBytes: buffer.length }
}

function truncateString(value, maxBytes) {
  return truncateUtf8Bytes(value, maxBytes).text
}

/** Remove terminal control/escape sequences from displayed transcript text. */
export function stripTerminalControls(value) {
  let text = String(value ?? "").replace(/\r\n?/g, "\n")
  for (const pattern of ANSI_PATTERNS) text = text.replace(pattern, "")
  return text.replace(CONTROL_PATTERN, "")
}

/** Redact common credential shapes while preserving filesystem paths. */
export function redactCredentials(value) {
  let text = String(value ?? "")
  text = text.replace(
    /(authorization\s*[:=]\s*)(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    "$1[redacted]"
  )
  text = text.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]")
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret)(\s*["']?\s*[:=]\s*["']?)([^\s"',&;]+)/gi,
    "$1$2[redacted]"
  )
  text = text.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    "$1[redacted]:[redacted]@"
  )
  return text
}

/** Sanitation applied to every string leaving the adapter to a model/terminal. */
export function sanitizeTranscriptText(value) {
  return redactCredentials(stripTerminalControls(value))
}

function oneLine(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

function boundedField(value, maxBytes) {
  const result = truncateUtf8Bytes(value, maxBytes)
  return { value: result.text, truncated: result.truncated, originalBytes: result.originalBytes }
}

function textBlocks(message) {
  const content = message?.content
  if (typeof content === "string") return { text: content, thinking: "", calls: [] }
  let text = ""
  let thinking = ""
  const calls = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue
      if (block.type === "text" && typeof block.text === "string") text += block.text
      else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinking += block.thinking
      } else if (block.type === "toolCall" || block.type === "tool_call") {
        calls.push(block)
      }
    }
  }
  return { text, thinking, calls }
}

function resultText(result) {
  const content = result?.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text)
    else if (typeof block.type === "string") {
      const size =
        typeof block.size === "number"
          ? ` ${block.size}B`
          : typeof block.bytes === "number"
            ? ` ${block.bytes}B`
            : ""
      parts.push(`[${block.type}${size}]`)
    }
  }
  return parts.join("\n")
}

function argsText(args) {
  if (args === undefined) return ""
  if (typeof args === "string") return args
  try {
    return JSON.stringify(args)
  } catch {
    return String(args)
  }
}

function boundedRecord(record) {
  const encoded = JSON.stringify(record)
  if (Buffer.byteLength(encoded, "utf8") <= MAX_TRANSCRIPT_RECORD_BYTES) return record
  const copy = { ...record }
  const textKey = ["text", "output", "args", "message"].find((key) => typeof copy[key] === "string")
  if (textKey) {
    const overhead = Buffer.byteLength(JSON.stringify({ ...copy, [textKey]: "" }), "utf8")
    const remaining = Math.max(0, MAX_TRANSCRIPT_RECORD_BYTES - overhead - 32)
    copy[textKey] = truncateString(copy[textKey], remaining)
  }
  copy.truncated = true
  return copy
}

function isPinned(record) {
  return record?.pinned === true
}

/**
 * Create a bounded, ordered transcript handle for one child job.
 *
 * The handle is fed raw Pi JSON records and raw stderr chunks, keeps a live
 * activity snapshot, and freezes synchronously at terminal emission.
 */
export function createTranscriptHandle({
  jobId,
  description = "",
  model,
  thinking,
  cwd,
  prompt = "",
  now = () => Date.now(),
} = {}) {
  const modelSpec =
    typeof model === "string"
      ? model
      : model && typeof model === "object"
        ? [model.provider, model.id].filter(Boolean).join("/")
        : ""
  const promptText = String(prompt ?? "")
  const promptSha256 = sha256(promptText)
  const promptBounded = boundedField(promptText, MAX_TRANSCRIPT_TEXT_BYTES)
  const meta = {
    jobId,
    description: truncateString(description, 512),
    model: truncateString(modelSpec, 128),
    thinking: thinking === undefined ? "" : String(thinking),
    cwd: truncateString(cwd ?? "", 512),
  }
  const entries = []
  const subs = new Set()
  let seq = 0
  let droppedEntries = 0
  let frozen = false
  let terminal = undefined
  let revision = 0
  let recordBytes = 0
  let lastEventAt = now()
  let activity = undefined
  let streamingText = ""
  let streamingThinking = ""
  let streamingTools = new Map()
  let stderrDecoder
  let stderrPending = ""
  let collectorError = undefined
  let assistantMessageSeen = false

  function bumpActivity(patch) {
    lastEventAt = now()
    activity = {
      seq,
      updatedAt: lastEventAt,
      text: patch.text ?? "",
      toolName: patch.toolName,
      toolCallId: patch.toolCallId,
      isError: patch.isError,
    }
  }

  function notify() {
    revision += 1
    for (const listener of [...subs]) {
      try {
        listener(revision)
      } catch {
        // A subscriber failure never changes transcript capture.
      }
    }
  }

  function byteSize(record) {
    return Buffer.byteLength(JSON.stringify(record), "utf8") + 1
  }

  function evictIfNeeded() {
    while (
      entries.length > MAX_TRANSCRIPT_RECORDS ||
      recordBytes > TRANSCRIPT_RECORD_BUDGET_BYTES
    ) {
      const index = entries.findIndex((record) => !isPinned(record))
      if (index === -1) break
      const [removed] = entries.splice(index, 1)
      recordBytes -= removed._bytes ?? byteSize(removed)
      droppedEntries += 1
    }
  }

  function append(record) {
    if (frozen) return undefined
    const nextSeq = ++seq
    const stored = {
      ...boundedRecord({
        v: TRANSCRIPT_SCHEMA_VERSION,
        seq: nextSeq,
        ts: now(),
        ...record,
      }),
    }
    const bytes = byteSize(stored)
    Object.defineProperty(stored, "_bytes", { value: bytes, enumerable: false })
    entries.push(stored)
    recordBytes += bytes
    evictIfNeeded()
    lastEventAt = now()
    notify()
    return stored
  }

  function setTextActivity() {
    const source = streamingText || streamingThinking
    bumpActivity({
      text: tailGraphemes(source, ACTIVITY_MAX_CHARS),
      isError: false,
    })
  }

  function clearStreaming() {
    streamingText = ""
    streamingThinking = ""
    streamingTools = new Map()
  }

  function handleAssistantMessage(message) {
    const { text, thinking: thinkingText } = textBlocks(message)
    const boundedText = boundedField(text, MAX_TRANSCRIPT_TEXT_BYTES)
    const boundedThinking = boundedField(thinkingText, MAX_TRANSCRIPT_THINKING_BYTES)
    const errorMessage =
      typeof message?.errorMessage === "string"
        ? boundedField(message.errorMessage, MAX_TRANSCRIPT_ERROR_BYTES).value
        : undefined
    const usage =
      message?.usage && typeof message.usage === "object"
        ? {
            ...(message.usage.input === undefined ? {} : { input: message.usage.input }),
            ...(message.usage.output === undefined ? {} : { output: message.usage.output }),
          }
        : undefined
    append({
      kind: "message",
      role: "assistant",
      text: boundedText.value,
      ...(boundedText.truncated
        ? { textTruncated: true, textOriginalBytes: boundedText.originalBytes }
        : {}),
      ...(boundedThinking.value
        ? {
            thinking: boundedThinking.value,
            ...(boundedThinking.truncated
              ? { thinkingTruncated: true, thinkingOriginalBytes: boundedThinking.originalBytes }
              : {}),
          }
        : {}),
      ...(typeof message?.stopReason === "string" ? { stopReason: message.stopReason } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(usage && (usage.input !== undefined || usage.output !== undefined) ? { usage } : {}),
    })
    assistantMessageSeen = true
    clearStreaming()
    bumpActivity({ text: tailGraphemes(text, ACTIVITY_MAX_CHARS) })
  }

  function handleUserMessage(message) {
    const { text } = textBlocks(message)
    if (sha256(text) === promptSha256) return
    const bounded = boundedField(text, MAX_TRANSCRIPT_TEXT_BYTES)
    append({
      kind: "user",
      text: bounded.value,
      ...(bounded.truncated ? { truncated: true, originalBytes: bounded.originalBytes } : {}),
      promptSha256: sha256(text),
    })
  }

  function handleToolStart(record) {
    const rawArgs = argsText(record.args)
    const args = boundedField(rawArgs, MAX_TRANSCRIPT_TOOL_ARGS_BYTES)
    const summary = boundedField(humanizeToolArguments(rawArgs), 400)
    append({
      kind: "tool_call",
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      args: args.value,
      ...(summary.value ? { summary: summary.value } : {}),
      ...(args.truncated ? { truncated: true, originalArgsBytes: args.originalBytes } : {}),
    })
    bumpActivity({
      toolName: record.toolName,
      toolCallId: record.toolCallId,
      text: summary.value || humanizeToolArguments(rawArgs),
    })
  }

  function handleToolEnd(record) {
    const output = boundedField(resultText(record.result), MAX_TRANSCRIPT_TOOL_RESULT_BYTES)
    append({
      kind: "tool_result",
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      isError: record.isError === true,
      output: output.value,
      ...(output.truncated ? { truncated: true, originalOutputBytes: output.originalBytes } : {}),
      ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
    })
    bumpActivity({
      toolName: record.toolName,
      toolCallId: record.toolCallId,
      text: tailGraphemes(output.value, ACTIVITY_MAX_CHARS),
      isError: record.isError === true,
    })
  }

  function handleMessageUpdate(record) {
    const event = record?.assistantMessageEvent
    if (!event || typeof event !== "object") return
    switch (event.type) {
      case "text_delta":
        if (typeof event.delta === "string")
          streamingText = tailGraphemes(streamingText + event.delta, 4096)
        setTextActivity()
        break
      case "thinking_delta":
        if (typeof event.delta === "string") {
          streamingThinking = tailGraphemes(streamingThinking + event.delta, 4096)
        }
        setTextActivity()
        break
      case "text_end":
        if (typeof event.content === "string") streamingText = event.content
        setTextActivity()
        break
      case "thinking_end":
        if (typeof event.content === "string") streamingThinking = event.content
        setTextActivity()
        break
      case "toolcall_start": {
        const index = actionIndex(event.contentIndex)
        const id = event.id ?? event.toolCall?.id
        const name = event.toolName ?? event.toolCall?.name
        streamingTools.set(index, { id, toolName: name, args: "" })
        bumpActivity({ toolName: name, toolCallId: id, text: "" })
        break
      }
      case "toolcall_delta": {
        const index = actionIndex(event.contentIndex)
        const active = streamingTools.get(index) ?? { args: "" }
        active.args = `${active.args}${event.delta ?? ""}`
        streamingTools.set(index, active)
        bumpActivity({
          toolName: active.toolName,
          toolCallId: active.id,
          text: humanizeToolArguments(active.args),
        })
        break
      }
      case "toolcall_end": {
        const index = actionIndex(event.contentIndex)
        const call = event.toolCall ?? {}
        streamingTools.set(index, {
          id: call.id ?? streamingTools.get(index)?.id,
          toolName: call.name ?? call.toolName ?? streamingTools.get(index)?.toolName,
          args:
            typeof call.arguments === "string"
              ? call.arguments
              : JSON.stringify(call.arguments ?? {}),
        })
        const active = streamingTools.get(index)
        bumpActivity({
          toolName: active.toolName,
          toolCallId: active.id,
          text: humanizeToolArguments(active.args ?? ""),
        })
        break
      }
      default:
        break
    }
  }

  function actionIndex(value) {
    return Number.isSafeInteger(value) ? value : 0
  }

  function handleRecord(record) {
    if (frozen || !record || typeof record !== "object") return
    try {
      switch (record.type) {
        case "message_update":
          handleMessageUpdate(record)
          break
        case "message_end": {
          const message = record.message
          if (message?.role === "assistant") handleAssistantMessage(message)
          else if (message?.role === "user") handleUserMessage(message)
          // toolResult messages duplicate tool_execution_end records.
          break
        }
        case "tool_execution_start":
          handleToolStart(record)
          break
        case "tool_execution_end":
          handleToolEnd(record)
          break
        case "tool_execution_update": {
          const partial = boundedField(resultText(record.partialResult), ACTIVITY_MAX_CHARS)
          bumpActivity({
            toolName: record.toolName,
            toolCallId: record.toolCallId,
            text: partial.value,
          })
          break
        }
        case "agent_start":
          append({ kind: "lifecycle", event: "agent_start" })
          break
        case "agent_settled":
          append({ kind: "lifecycle", event: "agent_settled", aborted: record.aborted === true })
          break
        case "auto_retry_start":
          append({
            kind: "lifecycle",
            event: "auto_retry_start",
            attempt: record.attempt,
            maxAttempts: record.maxAttempts,
            errorMessage: truncateString(record.errorMessage ?? "", MAX_TRANSCRIPT_ERROR_BYTES),
          })
          break
        case "auto_retry_end":
          append({
            kind: "lifecycle",
            event: "auto_retry_end",
            success: record.success === true,
            ...(record.finalError
              ? {
                  errorMessage: truncateString(
                    String(record.finalError),
                    MAX_TRANSCRIPT_ERROR_BYTES
                  ),
                }
              : {}),
          })
          break
        case "compaction_start":
          append({ kind: "lifecycle", event: "compaction_start", reason: record.reason })
          break
        case "compaction_end":
          append({
            kind: "lifecycle",
            event: "compaction_end",
            reason: record.reason,
            aborted: record.aborted === true,
            ...(record.willRetry === undefined ? {} : { willRetry: record.willRetry === true }),
          })
          break
        default:
          // Message starts, turn/agent aggregates, queue/state events, headers,
          // and unrelated records are deliberately not copied into the log.
          break
      }
    } catch (error) {
      collectorError = error?.message ?? String(error)
    }
  }

  function flushStderrLine(line, truncated = false) {
    if (!line && !truncated) return
    const bounded = boundedField(line, MAX_TRANSCRIPT_STDERR_BYTES)
    append({
      kind: "stderr",
      text: bounded.value,
      ...(bounded.truncated || truncated
        ? { truncated: true, originalBytes: bounded.originalBytes }
        : {}),
    })
  }

  function recordStderr(chunk) {
    if (frozen || collectorError !== undefined) return
    try {
      stderrDecoder ??= new TextDecoder("utf-8", { fatal: false })
      const text =
        typeof chunk === "string" ? chunk : stderrDecoder.decode(toBuffer(chunk), { stream: true })
      stderrPending += text
      let newline = stderrPending.indexOf("\n")
      while (newline !== -1) {
        const line = stderrPending.slice(0, newline).replace(/\r$/, "")
        stderrPending = stderrPending.slice(newline + 1)
        flushStderrLine(line)
        newline = stderrPending.indexOf("\n")
      }
      while (Buffer.byteLength(stderrPending, "utf8") > MAX_TRANSCRIPT_STDERR_BYTES) {
        // Keep one bounded line from an overlong stderr run, then mark rest.
        const slice = stderrPending.slice(0, MAX_TRANSCRIPT_STDERR_BYTES)
        stderrPending = stderrPending.slice(slice.length)
        flushStderrLine(slice, stderrPending.length > 0)
      }
    } catch (error) {
      collectorError = error?.message ?? String(error)
    }
  }

  function endStderr() {
    if (frozen) return
    try {
      if (stderrDecoder) {
        const tail = stderrDecoder.decode()
        if (tail) stderrPending += tail
        stderrDecoder = undefined
      }
      if (stderrPending) {
        flushStderrLine(stderrPending)
        stderrPending = ""
      }
    } catch (error) {
      collectorError = error?.message ?? String(error)
    }
  }

  function noteProblem(problem) {
    if (frozen || !problem) return
    append({
      kind: "lifecycle",
      event: "parser_problem",
      isProblem: true,
      code: String(problem.code ?? "PROBLEM"),
      message: truncateString(problem.message ?? "", MAX_TRANSCRIPT_ERROR_BYTES),
    })
  }

  function setTerminal(terminalEvent) {
    if (terminal !== undefined) return
    terminal = {
      state: terminalEvent?.state,
      error: terminalEvent?.error,
    }
    if (terminal.error) {
      append({
        kind: "error",
        code: String(terminal.error.code ?? "ERROR"),
        message: truncateString(
          sanitizeTranscriptText(terminal.error.message ?? ""),
          MAX_TRANSCRIPT_ERROR_BYTES
        ),
      })
    }
  }

  function freeze() {
    if (frozen) return
    endStderr()
    frozen = true
    notify()
  }

  function snapshot() {
    const records = entries.map((record) => {
      const copy = { ...record }
      if (copy.kind === "lifecycle" && copy.isProblem) copy.isProblem = true
      return copy
    })
    return {
      schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
      meta: { ...meta },
      entries: records,
      droppedEntries,
      terminal,
      collectorError,
      totalRecords: records.length + droppedEntries,
      lastSeq: seq,
      frozen,
    }
  }

  function activitySnapshot() {
    if (!activity) return undefined
    return {
      ...activity,
      text: sanitizeTranscriptText(activity.text ?? ""),
      updatedAt: lastEventAt,
    }
  }

  function subscribe(listener) {
    subs.add(listener)
    return () => subs.delete(listener)
  }

  // Seed pinned P0 launch records so input and metadata survive any eviction.
  append({ kind: "meta", ...meta, pinned: true })
  append({
    kind: "user",
    text: promptBounded.value,
    ...(promptBounded.truncated
      ? { truncated: true, originalBytes: promptBounded.originalBytes }
      : {}),
    promptSha256,
    pinned: true,
  })

  return {
    get jobId() {
      return jobId
    },
    get frozen() {
      return frozen
    },
    get revision() {
      return revision
    },
    get droppedEntries() {
      return droppedEntries
    },
    get collectorError() {
      return collectorError
    },
    record: handleRecord,
    recordStderr,
    endStderr,
    noteProblem,
    setTerminal,
    freeze,
    snapshot,
    activity: activitySnapshot,
    subscribe,
    hasAssistantMessage: () => assistantMessageSeen,
  }
}

/** Serialize a frozen snapshot as a bounded NDJSON document (≤ 512 KiB). */
export function encodeTranscriptDocument(snapshot) {
  const header = {
    v: TRANSCRIPT_SCHEMA_VERSION,
    kind: "transcript_meta",
    schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    mediaType: TRANSCRIPT_MEDIA_TYPE,
    droppedEntries: snapshot?.droppedEntries ?? 0,
    collectorError: snapshot?.collectorError
      ? truncateString(String(snapshot.collectorError), 512)
      : null,
    meta: snapshot?.meta ?? {},
  }
  let headerLine = JSON.stringify(header)
  if (Buffer.byteLength(headerLine, "utf8") > TRANSCRIPT_META_MAX_BYTES) {
    header.meta = {
      ...(header.meta ?? {}),
      description: truncateString(header.meta?.description ?? "", 256),
      cwd: truncateString(header.meta?.cwd ?? "", 256),
      model: truncateString(header.meta?.model ?? "", 64),
      thinking: truncateString(header.meta?.thinking ?? "", 32),
    }
    headerLine = JSON.stringify(header)
    if (Buffer.byteLength(headerLine, "utf8") > TRANSCRIPT_META_MAX_BYTES) {
      headerLine = JSON.stringify({
        v: TRANSCRIPT_SCHEMA_VERSION,
        kind: "transcript_meta",
        schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
        mediaType: TRANSCRIPT_MEDIA_TYPE,
        droppedEntries: header.droppedEntries,
        collectorError: null,
        meta: {},
      })
    }
  }
  const inputEntries = Array.isArray(snapshot?.entries) ? [...snapshot.entries] : []
  let entries = []
  let kept = []
  let evicted = 0
  let bytes = Buffer.byteLength(headerLine, "utf8") + 1
  for (const entry of inputEntries) {
    const line = JSON.stringify(entry)
    const lineBytes = Buffer.byteLength(line, "utf8") + 1
    if (bytes + lineBytes <= MAX_TRANSCRIPT_DOCUMENT_BYTES) {
      entries.push(entry)
      kept.push(line)
      bytes += lineBytes
      continue
    }
    // Drop the oldest non-pinned record to make room, or skip this entry.
    while (entries.length > 0 && bytes + lineBytes > MAX_TRANSCRIPT_DOCUMENT_BYTES) {
      const index = entries.findIndex((record) => !isPinned(record))
      if (index === -1) break
      bytes -= Buffer.byteLength(kept[index], "utf8") + 1
      entries.splice(index, 1)
      kept.splice(index, 1)
      evicted += 1
    }
    if (bytes + lineBytes <= MAX_TRANSCRIPT_DOCUMENT_BYTES) {
      entries.push(entry)
      kept.push(line)
      bytes += lineBytes
    } else if (!isPinned(entry)) {
      evicted += 1
    }
  }
  if (evicted > 0) {
    header.droppedEntries = (header.droppedEntries ?? 0) + evicted
    headerLine = JSON.stringify(header)
  }
  return Buffer.from(`${[headerLine, ...kept].join("\n")}\n`, "utf8")
}

/** Parse a bounded transcript document; malformed lines are skipped, never guessed. */
export function parseTranscriptDocument(input) {
  const text = typeof input === "string" ? input : toBuffer(input).toString("utf8")
  let header
  const entries = []
  let malformed = 0
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      malformed += 1
      continue
    }
    if (!header && record?.kind === "transcript_meta") {
      header = record
      continue
    }
    if (record && typeof record === "object" && typeof record.kind === "string") {
      entries.push(record)
    } else {
      malformed += 1
    }
  }
  if (!header) return undefined
  return {
    meta: header.meta ?? {},
    entries,
    droppedEntries: Number.isSafeInteger(header.droppedEntries) ? header.droppedEntries : 0,
    collectorError: header.collectorError ?? null,
    malformed,
  }
}

function matchesKinds(record, kinds) {
  if (!Array.isArray(kinds) || kinds.length === 0) return true
  const set = new Set(kinds)
  if (record.kind === "user") return set.has("message")
  if (record.kind === "message") return set.has("message")
  if (record.kind === "tool_call" || record.kind === "tool_result") return set.has("tool")
  if (record.kind === "stderr") return set.has("stderr")
  if (record.kind === "error") return set.has("error")
  if (record.kind === "lifecycle") {
    if (record.isProblem === true) return set.has("error") || set.has("lifecycle")
    return set.has("lifecycle")
  }
  return false
}

/**
 * Select a bounded slice from a snapshot/document view. Shared by `subagent_log`
 * over live handles and parsed artifacts so pagination is identical.
 */
export function sliceTranscript(snapshot, { tail = 12, beforeSeq, kinds, all = false } = {}) {
  const sourceEntries = Array.isArray(snapshot?.entries) ? snapshot.entries : []
  const limit = Math.min(50, Math.max(1, Number.isFinite(tail) ? Math.trunc(tail) : 12))
  const metaRecord = sourceEntries.find((record) => record.kind === "meta")
  const meta = snapshot?.meta ?? (metaRecord ? { ...metaRecord } : {})
  const isKindsFiltered = Array.isArray(kinds) && kinds.length > 0
  const filtered = sourceEntries
    .filter((record) => record.kind !== "meta")
    .filter((record) => (isKindsFiltered ? matchesKinds(record, kinds) : record.kind !== "meta"))
    .filter((record) => (beforeSeq === undefined ? true : record.seq < beforeSeq))
    .sort((left, right) => left.seq - right.seq)
  const selected = all ? filtered : filtered.slice(Math.max(0, filtered.length - limit))
  const firstSeq = selected[0]?.seq
  const lastSeq = selected[selected.length - 1]?.seq
  const hasMore = firstSeq !== undefined && filtered.some((record) => record.seq < firstSeq)
  return {
    meta,
    entries: selected,
    droppedEntries: snapshot?.droppedEntries ?? 0,
    collectorError: snapshot?.collectorError ?? undefined,
    firstSeq,
    lastSeq,
    hasMore,
    selectedCount: selected.length,
  }
}

/** One-line, sanitized human/model rendering of a transcript record. */
export function formatTranscriptEntry(record) {
  const bounded = (text, max = 1024) => truncateString(sanitizeTranscriptText(oneLine(text)), max)
  switch (record?.kind) {
    case "user":
      return `user: ${bounded(record.text)}`
    case "message":
      return [
        "assistant: ",
        bounded(record.text, 512),
        record.thinking ? ` [thinking: ${bounded(record.thinking, 200)}]` : "",
        record.stopReason ? ` (stop=${record.stopReason})` : "",
        record.errorMessage ? ` error=${bounded(record.errorMessage, 200)}` : "",
      ].join("")
    case "tool_call":
      return `tool_call ${record.toolName ?? "tool"} ${bounded(record.args, 400)}`
    case "tool_result":
      return `tool_result ${record.toolName ?? "tool"} ${record.isError ? "error" : "ok"} ${bounded(
        record.output,
        400
      )}`
    case "stderr":
      return `stderr: ${bounded(record.text)}`
    case "error":
      return `error ${record.code ?? "ERROR"}: ${bounded(record.message, 500)}`
    case "lifecycle":
      if (record.event === "parser_problem") {
        return `problem ${record.code ?? "PROBLEM"}: ${bounded(record.message, 400)}`
      }
      return `lifecycle ${
        record.event ?? "event"
      }${record.reason ? ` (${record.reason})` : ""}${record.success === true ? " ok" : ""}${
        record.success === false ? " failed" : ""
      }`
    default:
      return `${record?.kind ?? "entry"}: ${bounded(record?.text ?? record?.message ?? "")}`
  }
}

/** Format an ISO timestamp for a human transcript without changing its bytes. */
export function formatClockTime(value) {
  const timestamp = Number(value)
  if (!Number.isFinite(timestamp)) return "--:--:--"
  return new Date(timestamp).toISOString().slice(11, 19)
}

function humanArgumentObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  for (const key of [
    "command",
    "path",
    "pattern",
    "query",
    "description",
    "url",
    "message",
    "content",
    "text",
  ]) {
    const candidate = value[key]
    if (typeof candidate === "string" && candidate.length > 0) return `${key}=${candidate}`
  }
  const entries = Object.entries(value).slice(0, 3)
  if (entries.length === 0) return "arguments unavailable"
  return entries
    .map(([key, item]) => {
      if (typeof item === "string") return `${key}=${item}`
      if (Array.isArray(item)) return `${key}=[${item.length} items]`
      if (item && typeof item === "object")
        return `${key}={${Object.keys(item).slice(0, 3).join(",")}}`
      return `${key}=${String(item)}`
    })
    .join(" ")
}

function redactJobIds(value) {
  return String(value ?? "").replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    "[job]"
  )
}

function humanizeToolArgumentsUnsafe(args) {
  if (args === undefined || args === null || args === "") return ""
  if (typeof args === "string") {
    const trimmed = args.trim()
    if (trimmed.startsWith("{")) {
      try {
        return humanArgumentObject(JSON.parse(trimmed)) ?? "arguments unavailable"
      } catch {
        return "arguments truncated/unavailable"
      }
    }
    return sanitizeTranscriptText(oneLine(args))
  }
  return humanArgumentObject(args) ?? "arguments unavailable"
}

/** Humanize tool arguments without ever echoing malformed or truncated JSON. */
export function humanizeToolArguments(args) {
  const value = humanizeToolArgumentsUnsafe(args)
  if (typeof args === "string" && args.trim().startsWith("[")) return "arguments unavailable"
  return redactJobIds(sanitizeTranscriptText(oneLine(value)))
}

/** Render one live activity snapshot as a bounded display string. */
export function formatActivity(activity, maxChars = ACTIVITY_MAX_CHARS) {
  if (!activity) return ""
  const name = activity.toolName ? `${activity.toolName} ` : ""
  const text = humanizeToolArguments(activity.text ?? "")
  const combined = `${name}${text}`.trim()
  return truncateGraphemeWidth(combined, Math.max(8, maxChars))
}

/** Human rendering of one transcript record: timestamp plus readable summary. */
export function formatTranscriptEntryHuman(record) {
  const time = formatClockTime(record?.ts)
  const bounded = (text, max = 400) =>
    truncateGraphemeWidth(redactJobIds(sanitizeTranscriptText(oneLine(text))), max)
  switch (record?.kind) {
    case "user":
      return `${time} user ${bounded(record.text)}`
    case "message":
      return `${time} assistant ${bounded(record.text, 512)}${
        record.thinking ? ` [thinking: ${bounded(record.thinking, 160)}]` : ""
      }${record.stopReason ? ` (stop=${record.stopReason})` : ""}${
        record.errorMessage ? ` error=${bounded(record.errorMessage, 200)}` : ""
      }`
    case "tool_call":
      return `${time} ${record.toolName ?? "tool"} ${bounded(
        record.summary ?? humanizeToolArguments(record.args),
        400
      )}`
    case "tool_result":
      return `${time} ${record.toolName ?? "tool"} ${record.isError ? "error" : "ok"} ${bounded(
        record.output,
        400
      )}`
    case "stderr":
      return `${time} stderr ${bounded(record.text)}`
    case "error":
      return `${time} error ${record.code ?? "ERROR"}: ${bounded(record.message, 500)}`
    case "lifecycle":
      if (record.event === "parser_problem") {
        return `${time} problem ${record.code ?? "PROBLEM"}: ${bounded(record.message, 400)}`
      }
      return `${time} lifecycle ${record.event ?? "event"}${
        record.reason ? ` (${record.reason})` : ""
      }${record.success === true ? " ok" : ""}${record.success === false ? " failed" : ""}`
    default:
      return `${time} ${record?.kind ?? "entry"} ${bounded(record?.text ?? record?.message ?? "")}`
  }
}

/** Deterministic bounded failure digest built from local transcript entries. */
export function formatFailureDigest(snapshot, error) {
  const lines = []
  const add = (value) => {
    const text = sanitizeTranscriptText(oneLine(value))
    if (text) lines.push(truncateString(text, 400))
  }
  if (error?.code || error?.message) {
    add(`${error.code ?? "ERROR"}${error.message ? `: ${error.message}` : ""}`)
  }
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : []
  const toolResults = entries.filter((record) => record.kind === "tool_result")
  const lastResult =
    [...toolResults].reverse().find((record) => record.isError === true) ??
    toolResults[toolResults.length - 1]
  if (lastResult) {
    const call = [...entries]
      .reverse()
      .find(
        (record) =>
          record.kind === "tool_call" &&
          (record.toolCallId === lastResult.toolCallId || record.toolName === lastResult.toolName)
      )
    add(
      `last tool: ${lastResult.toolName ?? call?.toolName ?? "tool"} ${
        call?.args ? truncateString(call.args, 180) : ""
      } → ${lastResult.isError ? "error" : "ok"} ${truncateString(lastResult.output ?? "", 220)}`
    )
  } else {
    const lastCall = [...entries].reverse().find((record) => record.kind === "tool_call")
    if (lastCall)
      add(`last tool: ${lastCall.toolName ?? "tool"} ${truncateString(lastCall.args ?? "", 180)}`)
  }
  const lastStderr = [...entries].reverse().find((record) => {
    if (record.kind !== "stderr") return false
    const text = stripTerminalControls(oneLine(record.text))
    return !/^Warning: No project session found .*creating .*$/i.test(text)
  })
  if (lastStderr) add(`stderr: ${truncateString(lastStderr.text ?? "", 220)}`)
  const lastAssistant = [...entries]
    .reverse()
    .find((record) => record.kind === "message" && record.role === "assistant")
  if (lastAssistant?.text) add(`last assistant: ${truncateString(lastAssistant.text, 240)}`)
  else if (lastAssistant?.errorMessage) {
    add(`last assistant: ${truncateString(lastAssistant.errorMessage, 240)}`)
  }
  if (lines.length <= 1) {
    const lastStderrOrErr = [...entries]
      .reverse()
      .find((record) => record.kind === "error" || record.kind === "lifecycle")
    if (lastStderrOrErr?.kind === "error")
      add(`${lastStderrOrErr.code}: ${lastStderrOrErr.message}`)
  }
  lines.push("Use subagent_log for the bounded transcript.")
  const boundedLines = []
  let used = 0
  for (const line of lines) {
    if (boundedLines.length >= FAILURE_DIGEST_MAX_LINES) break
    const remaining = FAILURE_DIGEST_MAX_BYTES - used
    if (remaining <= 16) break
    const next = truncateString(line, remaining - 1)
    boundedLines.push(next)
    used += Buffer.byteLength(next, "utf8") + 1
  }
  return boundedLines.join("\n")
}

/** Build the NDJSON record for a terminal error (used by tests/helpers). */
export function terminalErrorRecord(error) {
  return {
    v: TRANSCRIPT_SCHEMA_VERSION,
    kind: "error",
    code: String(error?.code ?? "ERROR"),
    message: truncateString(
      sanitizeTranscriptText(error?.message ?? ""),
      MAX_TRANSCRIPT_ERROR_BYTES
    ),
  }
}
