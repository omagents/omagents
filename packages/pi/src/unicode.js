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
const COMBINING = /\p{Mark}/u
const EMOJI = /\p{Extended_Pictographic}|\u200d|\ufe0f|\u20e3/u

export function graphemes(value) {
  const text = String(value ?? "")
  if (typeof Intl?.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
    return [...segmenter.segment(text)].map((entry) => entry.segment)
  }
  return Array.from(text)
}

function codePointWidth(codePoint) {
  for (const [start, end] of WIDE_RANGES) {
    if (codePoint >= start && codePoint <= end) return 2
  }
  return 1
}

function graphemeWidth(grapheme) {
  if (grapheme === "\t") return 2
  if (EMOJI.test(grapheme)) return 2
  let width = 0
  for (const character of grapheme) {
    if (COMBINING.test(character)) continue
    width += codePointWidth(character.codePointAt(0))
  }
  return Math.max(1, width)
}

export function displayWidth(value) {
  let width = 0
  for (const grapheme of graphemes(value)) width += graphemeWidth(grapheme)
  return width
}

export function truncateToWidth(value, width) {
  const text = String(value ?? "")
  if (width <= 0) return ""
  if (displayWidth(text) <= width) return text
  let used = 0
  let output = ""
  for (const grapheme of graphemes(text)) {
    const size = graphemeWidth(grapheme)
    if (used + size > Math.max(0, width - 1) && output.length > 0) break
    if (used + size > Math.max(0, width - 1) && output.length === 0) {
      if (size > width) return "…"
    }
    output += grapheme
    used += size
  }
  return displayWidth(output) >= width ? output : `${output}…`
}

export function wrapToWidth(value, width) {
  const limit = Math.max(1, Math.trunc(width))
  const lines = []
  for (const rawLine of String(value ?? "").split("\n")) {
    if (rawLine.length === 0) {
      lines.push("")
      continue
    }
    let current = ""
    let used = 0
    for (const grapheme of graphemes(rawLine)) {
      const size = graphemeWidth(grapheme)
      if (used + size > limit && current.length > 0) {
        lines.push(current)
        current = ""
        used = 0
      }
      if (size > limit && current.length === 0) {
        lines.push(grapheme)
        continue
      }
      current += grapheme
      used += size
    }
    lines.push(current)
  }
  return lines
}

/** Slice by whole grapheme clusters, never by UTF-16 code units. */
export function sliceByDisplayWidth(value, start, width) {
  let used = 0
  let currentStart = Math.max(0, Math.trunc(start))
  const clusters = graphemes(value)
  const selected = []
  let seenWidth = 0
  let started = currentStart === 0
  for (const grapheme of clusters) {
    const size = graphemeWidth(grapheme)
    if (!started && seenWidth + size > currentStart) started = true
    seenWidth += size
    if (!started) continue
    if (used + size > width) break
    selected.push(grapheme)
    used += size
  }
  return selected.join("")
}

/** Keep a suffix without splitting a grapheme cluster. */
export function tailGraphemes(value, count) {
  const clusters = graphemes(value)
  return clusters.slice(-Math.max(0, Math.trunc(count))).join("")
}

export function padEndToWidth(value, width) {
  const text = String(value ?? "")
  const remaining = Math.max(0, width - displayWidth(text))
  return `${text}${" ".repeat(remaining)}`
}
