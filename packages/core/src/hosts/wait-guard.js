/**
 * Wait guard.
 *
 * A resident rule that only forbids polling is not enough: the model knows what
 * not to do, then falls back to a fixed-duration `sleep` the moment it waits on
 * something that is not a Job Board lane. This module gives adapters a host
 * hook-ready detector plus the refusal text, so the rule can be *enforced* at the
 * tool boundary instead of merely suggested in a prompt.
 *
 * The detector is deliberately conservative: it refuses the two shapes that are
 * actually polling, and leaves retry pacing, build scripts, and any explicit
 * opt-out alone.
 */

import { EXTERNAL_WAIT_RULE } from "./tool-policy.js"

/** Setting this in the command opts one invocation out of the guard. */
export const SLEEP_OPT_OUT = "OMAGENTS_ALLOW_SLEEP"

/** Fixed sleeps shorter than this are retry pacing, not waiting for an outcome. */
export const POLLING_SLEEP_MIN_SECONDS = 30

const UNIT_SECONDS = Object.freeze({ s: 1, m: 60, h: 3600, d: 86400 })

// A sleep only counts at a command position: start of the string, after a
// separator, or as the first word of a loop body. A `sleep 300` mentioned inside
// a quoted string or an echoed message is not a wait.
// A leading run of `NAME=value` assignments is still a command position
// (`FOO=1 sleep 300`), so the prefix allows them before the keyword.
const COMMAND_POSITION_SLEEP =
  /(?:^|[;&|({]|\bdo\b|\bthen\b|\belse\b)\s*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|()]*\s+)*sleep\s+([0-9]+(?:\.[0-9]+)?)([smhd])?(?![0-9a-z])/gi

// A loop poll is a sleep inside a loop body. Matching the body first keeps a
// `for` header that merely mentions a sleep out of scope.
const LOOP_BODY = /\b(?:for|while|until)\b[\s\S]*?\bdo\b([\s\S]*?)\bdone\b/gi

const SLEEP_IN_BODY = /\bsleep\s+([0-9]+(?:\.[0-9]+)?)([smhd])?(?![0-9a-z])/i

// Some one-line loops are written without `done`; the fallback still requires a
// loop keyword, a `do`, and a sleep after it.
const OPEN_LOOP_WITH_SLEEP =
  /\b(?:for|while|until)\b[\s\S]*?\bdo\b[\s\S]*?\bsleep\s+([0-9]+(?:\.[0-9]+)?)([smhd])?(?![0-9a-z])/i

function toSeconds(value, unit) {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return undefined
  return amount * (UNIT_SECONDS[unit?.toLowerCase()] ?? 1)
}

/** The refusal a host returns in place of the blocked call. */
export const POLLING_SLEEP_REFUSAL = `Blocked: fixed-duration sleep polling. ${EXTERNAL_WAIT_RULE}`

/**
 * Detect a polling wait in one shell command.
 *
 * Returns `null` when the command is allowed, otherwise `{ kind, seconds, reason }`
 * where `kind` is `"loop"` (a sleep inside a while/until/for loop) or
 * `"long-sleep"` (a single sleep long enough to be an outcome wait).
 */
export function detectPollingSleep(command, { minSeconds = POLLING_SLEEP_MIN_SECONDS } = {}) {
  if (typeof command !== "string" || command.length === 0) return null
  if (new RegExp(`\\b${SLEEP_OPT_OUT}\\s*=\\s*1\\b`).test(command)) return null

  for (const body of command.matchAll(LOOP_BODY)) {
    const sleep = SLEEP_IN_BODY.exec(body[1])
    if (sleep) {
      return {
        kind: "loop",
        seconds: toSeconds(sleep[1], sleep[2]),
        reason: POLLING_SLEEP_REFUSAL,
      }
    }
  }

  const openLoop = OPEN_LOOP_WITH_SLEEP.exec(command)
  if (openLoop) {
    return {
      kind: "loop",
      seconds: toSeconds(openLoop[1], openLoop[2]),
      reason: POLLING_SLEEP_REFUSAL,
    }
  }

  for (const match of command.matchAll(COMMAND_POSITION_SLEEP)) {
    const seconds = toSeconds(match[1], match[2])
    if (seconds !== undefined && seconds >= minSeconds) {
      return { kind: "long-sleep", seconds, reason: POLLING_SLEEP_REFUSAL }
    }
  }
  return null
}

/**
 * Decide whether one host tool call is a blocked poll.
 *
 * Hosts pass the tool name and its raw input; only a shell command can poll, so
 * every other tool is allowed without inspecting arguments.
 */
export function assessToolCallWait({ toolName, input } = {}) {
  if (toolName !== "bash" && toolName !== "shell" && toolName !== "execute_bash") return null
  const command = typeof input?.command === "string" ? input.command : undefined
  return detectPollingSleep(command)
}
