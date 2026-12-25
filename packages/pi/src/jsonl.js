/**
 * Bounded JSONL/text parsing for a child's stdout and stderr.
 *
 * The parser is the only place that decides whether a stream was a clean EOF:
 * it applies backpressure through an awaited `write()`, enforces per-line and
 * per-stream byte bounds, validates strict UTF-8, and finalizes exactly one
 * bounded artifact per stream. Truncated or aborted output keeps its bounded
 * prefix with `complete=false` and `sourceBytes=null`; it never claims EOF.
 */

// A single Pi JSON-mode line can legitimately carry the whole low-level run:
// `agent_end` includes its complete `messages` array, and an assistant tool call
// can carry a large file write. Bound one line only by the stream allowance so a
// successful long child is never rejected for a legitimate aggregate record.
export const BOUNDED_JSONL_LIMITS = Object.freeze({
  maxLineBytes: 128 * 1024 * 1024,
  maxBytes: 128 * 1024 * 1024,
})

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8")
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  throw new TypeError("jsonl parser writes require string or byte content")
}

export function createBoundedJsonlParser({
  mode = "jsonl",
  maxLineBytes = BOUNDED_JSONL_LIMITS.maxLineBytes,
  maxBytes = BOUNDED_JSONL_LIMITS.maxBytes,
  writer,
  ready,
  onRecord,
  onProblem,
  onOverflow,
} = {}) {
  if (mode !== "jsonl" && mode !== "text") {
    throw new TypeError("jsonl parser mode must be jsonl or text")
  }
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new TypeError("maxLineBytes must be a positive safe integer")
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive safe integer")
  }

  let state = "open"
  let chain = Promise.resolve()
  let bytes = 0
  let acceptedBytes = 0
  let lateBytes = 0
  let lines = 0
  let records = 0
  let pendingLine = ""
  let pendingLineBytes = 0
  let truncated = false
  let lineTooLong = false
  let stopped = false
  let parserEnded = false
  let complete = false
  let sourceBytes = null
  let ref
  let artifactError
  let artifactFailed = false
  let overflowSignaled = false
  const problems = []
  const decoder = mode === "jsonl" ? new TextDecoder("utf-8", { fatal: true }) : undefined

  function problem(code, message) {
    const entry = { code, message }
    problems.push(entry)
    try {
      onProblem?.(entry)
    } catch {
      // A problem reporter cannot change parsing.
    }
    return entry
  }

  function requestTerminate(code, message) {
    if (overflowSignaled) return
    overflowSignaled = true
    try {
      onOverflow?.({ code, message })
    } catch {
      // The caller decides how to terminate; the parser stays bounded.
    }
  }

  function markTruncated(code, message) {
    if (truncated) return
    truncated = true
    stopped = true
    problem(code, message)
    requestTerminate(code, message)
  }

  async function writeArtifact(chunk) {
    if (!writer || artifactFailed) return
    try {
      if (ready) await ready
      await writer.write(chunk)
    } catch (error) {
      artifactFailed = true
      artifactError ??= error
      problem("ARTIFACT_WRITE_FAILED", error.message)
      requestTerminate("ARTIFACT_WRITE_FAILED", error.message)
    }
  }

  async function finalizeArtifact({ completed, source }) {
    if (!writer || artifactFailed) return
    try {
      if (ready) await ready
      ref = await writer.finalize({ complete: completed, sourceBytes: source })
    } catch (error) {
      artifactError = error
      artifactFailed = true
      complete = false
      sourceBytes = null
      problem("ARTIFACT_FINALIZE_FAILED", error.message)
    }
  }

  async function discardArtifact() {
    if (!writer || artifactFailed) return
    try {
      if (ready) await ready
      await writer.abort()
    } catch (error) {
      // An abort/discard failure is artifact evidence, not a silent cleanup. It
      // can never remain launch-failed-safe.
      artifactFailed = true
      artifactError = error
      complete = false
      sourceBytes = null
      ref = undefined
      problem("ARTIFACT_DISCARD_FAILED", error.message)
      return
    }
    artifactFailed = true
    ref = undefined
  }

  function consumeLine() {
    if (stopped) {
      pendingLine = ""
      pendingLineBytes = 0
      return
    }
    const line = pendingLine
    const lineBytes = pendingLineBytes
    pendingLine = ""
    pendingLineBytes = 0
    if (lineBytes > maxLineBytes) {
      lineTooLong = true
      markTruncated("JSONL_LINE_TOO_LONG", `A JSONL line exceeded ${maxLineBytes} bytes`)
      return
    }
    lines += 1
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line
    if (normalized.trim() === "") return
    try {
      const record = JSON.parse(normalized)
      records += 1
      onRecord?.(record, lines)
    } catch (error) {
      problem("JSONL_MALFORMED", `Line ${lines} is not valid JSON: ${error.message}`)
    }
  }

  function appendSegment(segment, segmentBytes) {
    if (stopped) return
    pendingLine += segment
    pendingLineBytes += segmentBytes
    if (pendingLineBytes > maxLineBytes) {
      markTruncated("JSONL_LINE_TOO_LONG", `A JSONL line exceeded ${maxLineBytes} bytes`)
      return
    }
  }

  async function consume(buffer) {
    if (state !== "open") {
      lateBytes += buffer.length
      return { accepted: false }
    }
    if (truncated) {
      // Remaining bytes still count for evidence but are not preserved.
      bytes += buffer.length
      lateBytes += buffer.length
      return { accepted: false }
    }

    if (bytes + buffer.length > maxBytes) {
      const remaining = Math.max(0, maxBytes - bytes)
      const allowed = buffer.subarray(0, remaining)
      bytes += buffer.length
      acceptedBytes += allowed.length
      if (allowed.length > 0) await writeArtifact(allowed)
      markTruncated("STDIO_OVERFLOW", `Output exceeded ${maxBytes} bytes`)
      return { accepted: true }
    }

    bytes += buffer.length
    acceptedBytes += buffer.length
    await writeArtifact(buffer)
    if (mode === "text" || stopped) return { accepted: true }

    let text
    try {
      text = decoder.decode(buffer, { stream: true })
    } catch {
      markTruncated("JSONL_UTF8_INVALID", "Output is not valid UTF-8")
      return { accepted: true }
    }

    let newline = text.indexOf("\n")
    while (newline !== -1) {
      const segment = text.slice(0, newline)
      text = text.slice(newline + 1)
      appendSegment(segment, Buffer.byteLength(segment, "utf8"))
      consumeLine()
      newline = text.indexOf("\n")
    }
    if (text.length > 0) appendSegment(text, Buffer.byteLength(text, "utf8"))
    return { accepted: true }
  }

  function snapshot() {
    return {
      ok: state !== "aborted" && !truncated && !artifactFailed && problems.length === 0,
      state,
      mode,
      bytes,
      acceptedBytes,
      lateBytes,
      lines,
      records,
      parserEnded,
      complete,
      sourceBytes,
      truncated: truncated || lineTooLong,
      artifactFailed,
      artifactError,
      problems: problems.map((entry) => ({ ...entry })),
      ref,
    }
  }

  function write(chunk) {
    let buffer
    try {
      buffer = toBuffer(chunk)
    } catch (error) {
      const failed = Promise.reject(error)
      failed.catch(() => {})
      return failed
    }
    chain = chain.then(() => consume(buffer))
    return chain
  }

  async function end() {
    await chain
    if (state !== "open") return snapshot()
    if (mode === "jsonl" && !stopped) {
      try {
        const tail = decoder.decode()
        if (tail) appendSegment(tail, Buffer.byteLength(tail, "utf8"))
      } catch {
        markTruncated("JSONL_UTF8_INVALID", "Output ended inside a UTF-8 sequence")
      }
      if (pendingLineBytes > 0 || pendingLine.length > 0) consumeLine()
    }
    state = "ended"
    parserEnded = true
    complete = !truncated && !artifactFailed
    sourceBytes = complete ? bytes : null
    await finalizeArtifact({ completed: complete, source: sourceBytes })
    return snapshot()
  }

  async function abort({
    discard = false,
    code = "STDIO_ABORTED",
    message = "Output was aborted",
  } = {}) {
    await chain
    if (state === "ended") return snapshot()
    if (state === "aborted") return snapshot()
    state = "aborted"
    parserEnded = false
    truncated = true
    stopped = true
    lineTooLong = true
    complete = false
    sourceBytes = null
    if (!discard) problem(code, message)
    if (discard) await discardArtifact()
    else await finalizeArtifact({ completed: false, source: null })
    return snapshot()
  }

  return { write, end, abort, snapshot }
}
