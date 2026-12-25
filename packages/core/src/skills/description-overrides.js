const SUPERPOWERS_DESCRIPTION_OVERRIDES = Object.freeze({
  brainstorming:
    "Use when requirements are ambiguous or a new feature or design needs exploration before implementation. Not for clear, bounded edits, turning an approved design into an implementation plan (writing-plans), or executing an existing plan.",
  "systematic-debugging":
    "Use when investigating a code bug, test failure, or unexpected program behavior before proposing fixes. Not for diagnosing skill selection, session routing, or Superpowers itself (diagnosing-superpowers).",
  "diagnosing-superpowers":
    "Use when diagnosing why a Superpowers session or skill route went wrong, including missed skills, repeated work, or unexpected cost. Not for investigating code bugs or test failures (systematic-debugging).",
  "writing-plans":
    "Use when requirements or an approved design are ready to become a multi-step implementation plan. Not for open-ended requirements discovery (brainstorming), executing a plan (executing-plans), or independent subagent implementation (subagent-driven-development).",
  "executing-plans":
    "Use when executing an approved plan yourself in the current session, continuing through all tasks and phases without pausing. Not for writing a new plan (writing-plans) or delegating independent plan tasks to subagents (subagent-driven-development).",
  "subagent-driven-development":
    "Use when executing an approved plan through independent tasks assigned to fresh subagents, continuing through all tasks and phases without pausing. Not for inline plan execution (executing-plans) or dispatching unrelated independent tasks (dispatching-parallel-agents).",
  "dispatching-parallel-agents":
    "Use when two or more independent tasks can proceed without shared state or sequential dependencies. Not for sequential phases of one plan (subagent-driven-development) or inline execution (executing-plans).",
  "requesting-code-review":
    "Use when implementation is complete and another reviewer should assess the changes before merge or PR. Not for processing feedback already received (receiving-code-review) or running release gates (pre-publish-review).",
  "receiving-code-review":
    "Use when evaluating and acting on code-review feedback already received. Not for requesting a new review (requesting-code-review).",
  "verification-before-completion":
    "Use when about to claim work is complete, fixed, or passing, before a commit or PR. Not for running declared publication and release-readiness gates (pre-publish-review).",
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
