const SUPERPOWERS_DESCRIPTION_OVERRIDES = Object.freeze({
  brainstorming:
    "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan.",
})

/** Return the host-neutral effective description declared for a skill, if any. */
export function skillDescriptionOverride({ source, id } = {}) {
  if (source !== "superpowers" || !Object.hasOwn(SUPERPOWERS_DESCRIPTION_OVERRIDES, id)) {
    return undefined
  }
  return SUPERPOWERS_DESCRIPTION_OVERRIDES[id]
}

/** Replace an existing top-level description without rewriting any other bytes. */
export function applySkillDescriptionOverride(content, { source, id } = {}) {
  const override = skillDescriptionOverride({ source, id })
  if (override === undefined) return content

  const opening = /^---(?:\r\n|\n)/.exec(content)
  if (!opening) return content

  const lines = content.slice(opening[0].length).split(/(?<=\n)/)
  const closingIndex = lines.findIndex((line) => /^---(?:\r?\n|$)/.test(line))
  if (closingIndex < 0) return content

  for (let index = 0; index < closingIndex; index += 1) {
    if (!/^description[ \t]*:/.test(lines[index])) continue

    const lineEnding = lines[index].endsWith("\r\n")
      ? "\r\n"
      : lines[index].endsWith("\n")
        ? "\n"
        : ""
    lines[index] = `description: ${JSON.stringify(override)}${lineEnding}`

    let continuationEnd = index + 1
    while (
      continuationEnd < closingIndex &&
      (/^[ \t]/.test(lines[continuationEnd]) || /^[ \t]*(?:\r?\n|$)/.test(lines[continuationEnd]))
    ) {
      continuationEnd += 1
    }
    lines.splice(index + 1, continuationEnd - index - 1)
    return opening[0] + lines.join("")
  }

  return content
}
